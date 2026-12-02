// The impersonated path for attachment uploads.
//
// The app credential (service account) cannot upload attachments: the Chat
// API's media.upload is user-auth only - the reference says so plainly, and
// a service account is hard-rejected (403). What does work is domain-wide
// delegation: the service account, configured to impersonate a user, acts as
// that user with the user scopes media.upload requires. The uploaded file
// then posts as that user, not as the app.
//
// The impersonated path is opt-in: it needs a GCP console admin grant
// (domain-wide delegation for the service account, scoped to the user it may
// impersonate) that is not a code change. Until that grant exists, the upload
// fails with a 403 from Google, which this package surfaces as a plain error.
package chatapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/jwt"
	chat "google.golang.org/api/chat/v1"
	googleapi "google.golang.org/api/googleapi"
	"google.golang.org/api/option"
	apithttp "google.golang.org/api/transport/http"
)

// defaultTokenURL is the OAuth2 token endpoint the JWT-bearer flow exchanges at.
const defaultTokenURL = "https://oauth2.googleapis.com/token"

// UploadScope is the scope media.upload requires. It is user-auth only.
const UploadScope = "https://www.googleapis.com/auth/chat.messages.create"

// serviceAccountKey is the subset of a Google service account JSON key the
// impersonated flow needs.
type serviceAccountKey struct {
	ClientEmail string `json:"client_email"`
	PrivateKey  string `json:"private_key"`
}

// impersonatedTokenSource builds a JWT-bearer token source that impersonates
// userEmail with scopes. subject != "" sets the sub claim, which is what makes
// the exchange domain-wide delegation rather than a two-legged JWT flow.
func impersonatedTokenSource(ctx context.Context, email, privateKeyPEM, userEmail, tokenURL string, scopes []string) (oauth2.TokenSource, error) {
	if email == "" || privateKeyPEM == "" {
		return nil, errors.New("chatapi: service account key needs client_email and private_key")
	}
	if userEmail == "" {
		return nil, errors.New("chatapi: an impersonated user is required for domain-wide delegation")
	}
	cfg := &jwt.Config{
		Email:      email,
		PrivateKey: []byte(privateKeyPEM),
		Subject:    userEmail,
		Scopes:     scopes,
		TokenURL:   tokenURL,
	}
	return cfg.TokenSource(ctx), nil
}

// newImpersonated is the constructor behind NewImpersonated. tokenURL and
// extraOpts exist for tests that point the service at a fake endpoint;
// production passes defaultTokenURL and no extra options.
func newImpersonated(ctx context.Context, keyFile, userEmail, tokenURL string, scopes []string, extraOpts []option.ClientOption) (*Client, error) {
	data, err := os.ReadFile(keyFile)
	if err != nil {
		return nil, fmt.Errorf("chatapi: read key file %s: %w", keyFile, err)
	}
	var key serviceAccountKey
	if err := json.Unmarshal(data, &key); err != nil {
		return nil, fmt.Errorf("chatapi: parse key file %s: %w", keyFile, err)
	}
	ts, err := impersonatedTokenSource(ctx, key.ClientEmail, key.PrivateKey, userEmail, tokenURL, scopes)
	if err != nil {
		return nil, err
	}
	opts := append([]option.ClientOption{option.WithTokenSource(ts)}, extraOpts...)
	svc, err := chat.NewService(ctx, opts...)
	if err != nil {
		return nil, fmt.Errorf("chatapi: create impersonated chat service: %w", err)
	}
	client, _, err := apithttp.NewClient(ctx, option.WithTokenSource(ts))
	if err != nil {
		return nil, fmt.Errorf("chatapi: create impersonated media client: %w", err)
	}
	client.Timeout = 2 * time.Minute
	return &Client{svc: svc, http: client}, nil
}

// NewImpersonated builds a Client that acts as userEmail via domain-wide
// delegation. It is the only way to upload attachments from this app. The
// image that comes back posts as userEmail, not as the app.
func NewImpersonated(ctx context.Context, keyFile, userEmail string, scopes ...string) (*Client, error) {
	if len(scopes) == 0 {
		scopes = []string{UploadScope}
	}
	return newImpersonated(ctx, keyFile, userEmail, defaultTokenURL, scopes, nil)
}

// UploadAttachment uploads data into space and returns the reference a message
// create needs. It fails with 403 until the GCP console grants the service
// account domain-wide delegation for userEmail.
func (c *Client) UploadAttachment(ctx context.Context, space, filename string, data []byte, contentType string) (*chat.AttachmentDataRef, error) {
	if space == "" {
		return nil, errors.New("chatapi: upload needs a space")
	}
	if filename == "" {
		return nil, errors.New("chatapi: upload needs a filename")
	}
	if len(data) == 0 {
		return nil, errors.New("chatapi: upload has no data")
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	resp, err := c.svc.Media.Upload(space, &chat.UploadAttachmentRequest{Filename: filename}).
		Media(bytes.NewReader(data), googleapi.ContentType(contentType)).
		Context(ctx).Do()
	if err != nil {
		return nil, fmt.Errorf("chatapi: upload attachment %s: %w", filename, err)
	}
	if resp == nil || resp.AttachmentDataRef == nil {
		return nil, errors.New("chatapi: upload response carried no attachmentDataRef")
	}
	return resp.AttachmentDataRef, nil
}

// PostWithAttachment posts text with an uploaded attachment. ref must come from
// UploadAttachment on this client; it is not a general-purpose reference.
func (c *Client) PostWithAttachment(ctx context.Context, text string, opts PostOpts, ref *chat.AttachmentDataRef) (*Message, error) {
	if ref == nil {
		return nil, errors.New("chatapi: post with attachment needs the ref from UploadAttachment")
	}
	if opts.Space == "" {
		return nil, errors.New("chatapi: post with attachment needs a space")
	}
	msg := &chat.Message{
		Text:         text,
		MarkupSyntax: "MARKUP_SYNTAX_MARKDOWN",
		Attachment:   []*chat.Attachment{{AttachmentDataRef: ref}},
	}
	if opts.Thread != "" {
		msg.Thread = &chat.Thread{Name: opts.Thread}
	}
	call := c.svc.Spaces.Messages.Create(opts.Space, msg)
	if opts.ClientID != "" {
		call = call.MessageId(opts.ClientID)
	}
	if option := replyOption(opts.Thread); option != "" {
		call = call.MessageReplyOption(option)
	}
	created, err := call.Context(ctx).Do()
	if err != nil {
		if IsDuplicate(err) {
			return nil, fmt.Errorf("%w (%s): %v", ErrDuplicate, opts.Space, err)
		}
		return nil, fmt.Errorf("chatapi: post to %s: %w", opts.Space, err)
	}
	return &Message{Name: created.Name, Text: created.Text}, nil
}
