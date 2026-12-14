package bridge

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/initialed85/pi-bot/internal/chatapi"
	"github.com/initialed85/pi-bot/internal/chatgate"
	"github.com/initialed85/pi-bot/internal/chatmsg"
	"github.com/initialed85/pi-bot/internal/gateway"
)

// ---------------------------------------------------------------- test doubles

type posted struct {
	name string
	text string
	opts chatapi.PostOpts
}

type fakeChat struct {
	mu           sync.Mutex
	posts        []posted
	patches      map[string]string
	deletes      []string
	downloads    map[string][]byte
	downloadType *string
	ownedThreads map[string]bool
	failPost     error
	nextName     int
}

func (f *fakeChat) Post(_ context.Context, text string, opts chatapi.PostOpts) (*chatapi.Message, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failPost != nil {
		return nil, f.failPost
	}
	f.nextName++
	name := fmt.Sprintf("%s/messages/fake-%d", opts.Space, f.nextName)
	if opts.ClientID != "" {
		for _, p := range f.posts {
			if p.opts.ClientID == opts.ClientID && p.opts.Space == opts.Space {
				// Chat refuses a duplicate custom id; mirror the 409 so tests can rely on it, and mirror
				// the wrapping too - callers distinguish "failed" from "already in the room" through
				// chatapi.IsDuplicate.
				return nil, fmt.Errorf("%w: client id %s", chatapi.ErrDuplicate, opts.ClientID)
			}
		}
	}
	f.posts = append(f.posts, posted{name: name, text: text, opts: opts})
	return &chatapi.Message{Name: name, Text: text}, nil
}

func (f *fakeChat) Update(_ context.Context, name, text string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.patches == nil {
		f.patches = map[string]string{}
	}
	f.patches[name] = text
	return nil
}

// Get mirrors Chat's behaviour for a `client-` id: the message keeps a server-assigned name, and the
// custom id only works as a lookup handle. The bridge depends on that to find a status bubble another
// delivery of the same event already posted.
func (f *fakeChat) Get(_ context.Context, name string) (*chatapi.Message, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if strings.HasPrefix(name, "client-") || strings.Contains(name, "/messages/client-") {
		id := name[strings.LastIndex(name, "/")+1:]
		for _, post := range f.posts {
			if post.opts.ClientID == id {
				return &chatapi.Message{Name: post.name, Text: post.text}, nil
			}
		}
		return nil, fmt.Errorf("chatapi: get %s: not found", name)
	}
	if text, ok := f.patches[name]; ok {
		return &chatapi.Message{Name: name, Text: text}, nil
	}
	for _, post := range f.posts {
		if post.name == name {
			return &chatapi.Message{Name: name, Text: post.text}, nil
		}
	}
	return nil, fmt.Errorf("chatapi: get %s: not found", name)
}

func (f *fakeChat) Delete(_ context.Context, name string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deletes = append(f.deletes, name)
	return nil
}

// GetSpace answers the routing question the room listener cannot answer from its own payload. The
// default here is a group room, because that is the least surprising space for an app fake: a test
// that wants a 1:1 says so by seeding ownedThreads-style data into spaces.
func (f *fakeChat) GetSpace(_ context.Context, name string) (*chatapi.SpaceInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return &chatapi.SpaceInfo{Name: name, SpaceType: "ROOM"}, nil
}

// nameOf finds the first posted message with exactly this text, for asserting on bubbles.
func (f *fakeChat) nameOf(text string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, post := range f.posts {
		if post.text == text {
			return post.name
		}
	}
	return ""
}

func (f *fakeChat) deletedNames() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.deletes...)
}

// lastPatch returns the most recent patch written to the given message name, plus whether any patch
// exists at all.
func (f *fakeChat) patchOf(name string) (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.patches[name]
	return v, ok
}

func (f *fakeChat) DownloadMedia(_ context.Context, ref string, _ int64) ([]byte, string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	data, ok := f.downloads[ref]
	if !ok {
		return nil, "", fmt.Errorf("no such attachment %q", ref)
	}
	if f.downloadType != nil {
		return data, *f.downloadType, nil
	}
	return data, "image/png", nil
}

func (f *fakeChat) HasBotMessage(_ context.Context, _, thread string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ownedThreads[thread], nil
}

func (f *fakeChat) lastPost() (string, chatapi.PostOpts, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.posts) == 0 {
		return "", chatapi.PostOpts{}, false
	}
	p := f.posts[len(f.posts)-1]
	return p.text, p.opts, true
}

func (f *fakeChat) postCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.posts)
}

func (f *fakeChat) allPosts() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, 0, len(f.posts))
	for _, p := range f.posts {
		out = append(out, p.text)
	}
	return out
}

type fakeGateway struct {
	mu        sync.Mutex
	prompts   []gateway.PromptRequest
	commands  []string
	aborts    int
	turns     map[string]gateway.Turn
	state     gateway.State
	commandOK bool
	// foldInto makes every prompt join one shared turn, which is what a steer does to a live run: the
	// bridge is handed a turn id that is not its own prompt id.
	foldInto string
}

func (g *fakeGateway) Prompt(_ context.Context, req gateway.PromptRequest) (gateway.PromptResponse, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.prompts = append(g.prompts, req)
	if g.foldInto != "" {
		turn := g.turns[g.foldInto]
		turn.ID = g.foldInto
		if turn.Status == "" {
			turn.Status = "running"
		}
		turn.Inputs = append(turn.Inputs, gateway.Input{ID: req.ID, Text: req.Text})
		g.turns[g.foldInto] = turn
		return gateway.PromptResponse{TurnID: g.foldInto, Folded: true, ID: req.ID}, nil
	}
	if _, ok := g.turns[req.ID]; !ok {
		g.turns[req.ID] = gateway.Turn{ID: req.ID, Status: "running", Inputs: []gateway.Input{{ID: req.ID, Text: req.Text}}}
	}
	return gateway.PromptResponse{TurnID: req.ID, ID: req.ID}, nil
}

func (g *fakeGateway) Turn(_ context.Context, id string) (gateway.Turn, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	turn, ok := g.turns[id]
	if !ok {
		return gateway.Turn{}, gateway.ErrUnknownTurn
	}
	return turn, nil
}

func (g *fakeGateway) Abort(_ context.Context) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.aborts++
	return nil
}

func (g *fakeGateway) Command(_ context.Context, name, args string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.commandOK && name != "chat-gateway" {
		return fmt.Errorf("unknown command %q", name)
	}
	g.commands = append(g.commands, "/"+name+" "+args)
	return nil
}

func (g *fakeGateway) State(_ context.Context) (gateway.State, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.state, nil
}

func (g *fakeGateway) Commands(_ context.Context) ([]gateway.Command, error) {
	return []gateway.Command{{Name: "chat-gateway", Description: "gateway status"}}, nil
}

func (g *fakeGateway) settle(id, text string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	turn := g.turns[id]
	turn.Status = "settled"
	turn.Text = text
	turn.Last = text
	turn.Turns = 3
	turn.Model = "rooter/test-model"
	g.turns[id] = turn
}

func (g *fakeGateway) setTurn(id string, turn gateway.Turn) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.turns[id] = turn
}

func (g *fakeGateway) promptCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.prompts)
}

func (g *fakeGateway) promptList() []gateway.PromptRequest {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]gateway.PromptRequest(nil), g.prompts...)
}

func (g *fakeGateway) lastPrompt() gateway.PromptRequest {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.prompts[len(g.prompts)-1]
}

// ---------------------------------------------------------------- harness

// fastConfig is the harness default. It runs bubble mode on purpose - that is the mode with the extra
// moving part (post the answer, then retire the status message), so it gets the coverage - while
// TestHandle_PatchModeReusesOneMessage covers the shipped default, where one message is rewritten in
// place. Chunking behaviour is the same in both.
func fastConfig() Config {
	return Config{
		Allowlist:             []string{"owner@example.com"},
		RequireMentionInRooms: true,
		PrefixWithSender:      true,
		StatusMode:            "bubble",
		PollInterval:          10 * time.Millisecond,
		MaxWait:               2 * time.Second,
		MaxChars:              4000,
		ImageMaxBytes:         1 << 20,
		MaxImages:             4,
	}
}

func fixtureBytes(t *testing.T, name string) []byte {
	t.Helper()
	// Reuse the parser fixtures; they live one package over.
	b, err := os.ReadFile(filepath.Join("..", "chatmsg", "testdata", name))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return b
}

// settleFixture rewrites a fixture's message name so a test can drive N distinct prompts.
func withText(t *testing.T, raw []byte, text string) []byte {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	chatObj := doc["chat"].(map[string]any)
	payload := chatObj["messagePayload"].(map[string]any)
	msg := payload["message"].(map[string]any)
	msg["text"] = text
	msg["argumentText"] = text
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return out
}

// withMessageName rewrites a fixture's message (and thread) name so one fixture can produce several
// distinct prompts without the bridge's message-name dedupe swallowing them.
func withMessageName(t *testing.T, raw []byte, name string) []byte {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	msg := doc["chat"].(map[string]any)["messagePayload"].(map[string]any)["message"].(map[string]any)
	msg["name"] = name
	if thread, ok := msg["thread"].(map[string]any); ok {
		space := strings.Split(name, "/messages/")[0]
		thread["name"] = space + "/threads/" + strings.Split(name, "/messages/")[1]
	}
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return out
}

func countPostsContaining(posts []string, needle string) int {
	n := 0
	for _, text := range posts {
		if strings.Contains(text, needle) {
			n++
		}
	}
	return n
}

func newTestBridge(t *testing.T) (*Bridge, *fakeChat, *fakeGateway) {
	t.Helper()
	chat := &fakeChat{downloads: map[string][]byte{}}
	gw := &fakeGateway{turns: map[string]gateway.Turn{}, state: gateway.State{Idle: true, Model: "rooter/test-model", Commands: 21}}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelError}))
	return New(chat, gw, fastConfig(), log), chat, gw
}

// ---------------------------------------------------------------- tests

func TestHandle_DMTextPrompt(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "what is 12*13?")
	if err := b.Handle(context.Background(), "psm-1", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if gw.promptCount() != 1 {
		t.Fatalf("prompts = %d, want 1", gw.promptCount())
	}
	prompt := gw.lastPrompt()
	if prompt.Text != "Owner Person <owner@example.com>: what is 12*13?" {
		t.Errorf("prompt text = %q, want sender-prefixed body", prompt.Text)
	}
	if prompt.Space != "spaces/m4d90aAAAAE" {
		t.Errorf("space = %q", prompt.Space)
	}
	gw.settle(prompt.ID, "156")
	b.Wait()
	text, opts, ok := chat.lastPost()
	if !ok {
		t.Fatalf("no chat post after settle")
	}
	if text != "156" {
		t.Errorf("final text = %q, want the answer and nothing else", text)
	}
	if opts.Space != "spaces/m4d90aAAAAE" {
		t.Errorf("reply space = %q", opts.Space)
	}
	if opts.Thread == "" {
		t.Errorf("reply must stay in the source thread, got %q", opts.Thread)
	}
	if !b.cfg.PrefixWithSender {
		t.Errorf("config lost PrefixWithSender through withDefaults")
	}
}

// Eyes go up the moment the bridge takes the message, so even a one-word answer produces two posts -
// the point is that the status bubble does not survive it.
func TestHandle_FastAnswerRetiresTheStatusBubble(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	b.cfg.PollInterval = 5 * time.Millisecond
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "hi")
	if err := b.Handle(context.Background(), "id-fast", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	gw.settle(gw.lastPrompt().ID, "hello")
	b.Wait()

	posts := chat.allPosts()
	if len(posts) != 2 {
		t.Fatalf("posts = %d, want [eyes, answer]: %#v", len(posts), posts)
	}
	if posts[0] != b.cfg.Eyes {
		t.Errorf("first post = %q, want the eyes glyph %q", posts[0], b.cfg.Eyes)
	}
	if posts[1] != "hello" {
		t.Errorf("answer post = %q, want exactly the model text", posts[1])
	}
	bubble := chat.nameOf(b.cfg.Eyes)
	if bubble == "" {
		t.Fatalf("no status bubble to retire")
	}
	if !hasName(chat.deletedNames(), bubble) {
		t.Errorf("status bubble %s was left in the thread; deletes = %v", bubble, chat.deletedNames())
	}
}

// While Pi works the bubble says 🤔 and nothing else: no partial answers, no step counts, no timings,
// no model names. Those live in the bridge log and the terminal.
func TestHandle_SlowAnswerShowsThinkingGlyph(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "long task")
	if err := b.Handle(context.Background(), "id-slow", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	id := gw.lastPrompt().ID
	time.Sleep(60 * time.Millisecond)
	gw.setTurn(id, gateway.Turn{ID: id, Status: "running", Turns: 5, Streaming: "counting numbers", Progress: "bash, write"})
	time.Sleep(60 * time.Millisecond)
	gw.settle(id, "done counting")
	b.Wait()

	bubble := chat.nameOf(b.cfg.Eyes)
	if bubble == "" {
		t.Fatalf("no eyes bubble was posted: %#v", chat.allPosts())
	}
	if got, ok := chat.patchOf(bubble); !ok || got != b.cfg.Thinking {
		t.Errorf("status bubble = %q, want the thinking glyph %q", got, b.cfg.Thinking)
	}
	text, _, _ := chat.lastPost()
	if text != "done counting" {
		t.Errorf("answer post = %q", text)
	}
	if !hasName(chat.deletedNames(), bubble) {
		t.Errorf("thinking bubble left behind: deletes = %v", chat.deletedNames())
	}
	for _, post := range chat.allPosts() {
		if strings.Contains(post, "counting numbers") || strings.Contains(post, "bash, write") {
			t.Errorf("Pi's internal progress leaked into Chat: %q", post)
		}
		if strings.Contains(post, "rooter/test-model") {
			t.Errorf("model name leaked into Chat: %q", post)
		}
	}
}

// StatusMode=patch is the quiet alternative: the eyes bubble is rewritten into the answer instead of
// deleted, so a thread gets one message from start to finish.
func TestHandle_PatchModeReusesOneMessage(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	b.cfg.StatusMode = "patch"
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "patch me")
	if err := b.Handle(context.Background(), "id-patch", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	id := gw.lastPrompt().ID
	time.Sleep(40 * time.Millisecond)
	gw.settle(id, "patched answer")
	b.Wait()

	posts := chat.allPosts()
	if len(posts) != 1 {
		t.Fatalf("posts = %d, want only the status bubble: %#v", len(posts), posts)
	}
	got, ok := chat.patchOf(chat.nameOf(b.cfg.Eyes))
	if !ok || got != "patched answer" {
		t.Errorf("bubble patched to %q (found=%v), want the answer", got, ok)
	}
	if len(chat.deletedNames()) != 0 {
		t.Errorf("patch mode must not delete anything: %v", chat.deletedNames())
	}
}

func TestHandle_IgnoresUnlistedSender(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "hello there")
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	chatObj := doc["chat"].(map[string]any)
	chatObj["messagePayload"].(map[string]any)["message"].(map[string]any)["sender"] = map[string]any{"email": "stranger@example.org"}
	blob, _ := json.Marshal(doc)
	if err := b.Handle(context.Background(), "id-stranger", blob); err != nil {
		t.Fatalf("handle: %v", err)
	}
	b.Wait()
	if gw.promptCount() != 0 || chat.postCount() != 0 {
		t.Errorf("unlisted sender must be silent: prompts=%d posts=%d", gw.promptCount(), chat.postCount())
	}
}

// An unmentioned message in a shared room is background noise; replying to it would make the bot
// unusable in a family space.
func TestHandle_IgnooresRoomMessageWithoutMention(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := fixtureBytes(t, "room_mention.json")
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	msg := doc["chat"].(map[string]any)["messagePayload"].(map[string]any)["message"].(map[string]any)
	msg["annotations"] = []any{}
	msg["text"] = "did you feed the dog"
	msg["argumentText"] = "did you feed the dog"
	blob, _ := json.Marshal(doc)
	if err := b.Handle(context.Background(), "id-nomention", blob); err != nil {
		t.Fatalf("handle: %v", err)
	}
	b.Wait()
	if gw.promptCount() != 0 || chat.postCount() != 0 {
		t.Errorf("unmentioned room message must be ignored: prompts=%d posts=%d", gw.promptCount(), chat.postCount())
	}
}

func TestHandle_RoomMentionPrompt(t *testing.T) {
	b, _, gw := newTestBridge(t)
	b.cfg.Allowlist = append(b.cfg.Allowlist, "member@example.com")
	if err := b.Handle(context.Background(), "id-mention", fixtureBytes(t, "room_mention.json")); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if gw.promptCount() != 1 {
		t.Fatalf("prompts = %d, want 1", gw.promptCount())
	}
	prompt := gw.lastPrompt()
	if prompt.Text != "Member Person <member@example.com>: hey what's up" {
		t.Errorf("prompt = %q, want mention stripped", prompt.Text)
	}
	if prompt.Space != "spaces/qi7VbgAAAAE" {
		t.Errorf("space = %q", prompt.Space)
	}
	gw.settle(prompt.ID, "nope")
	b.Wait()
}

func TestHandle_DuplicateIsDeduped(t *testing.T) {
	b, _, gw := newTestBridge(t)
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "once only")
	for i := 0; i < 3; i++ {
		if err := b.Handle(context.Background(), fmt.Sprintf("dup-%d", i), raw); err != nil {
			t.Fatalf("handle: %v", err)
		}
	}
	if gw.promptCount() != 1 {
		t.Errorf("prompts = %d, want 1 after three deliveries of the same Chat message", gw.promptCount())
	}
	gw.settle(gw.lastPrompt().ID, "ok")
	b.Wait()
}

func TestHandle_HelpCommandDoesNotPromptPi(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "/help")
	if err := b.Handle(context.Background(), "id-help", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	b.Wait()
	if gw.promptCount() != 0 {
		t.Errorf("prompts = %d, want 0 for a bridge command", gw.promptCount())
	}
	text, _, ok := chat.lastPost()
	if !ok {
		t.Fatalf("no help reply")
	}
	if want := "/steer <text>"; !contains(text, want) {
		t.Errorf("help text missing %q: %s", want, text)
	}
}

func TestHandle_StopCommandAborts(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "/stop")
	if err := b.Handle(context.Background(), "id-stop", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	b.Wait()
	if gw.aborts != 1 {
		t.Errorf("aborts = %d, want 1", gw.aborts)
	}
	if text, _, _ := chat.lastPost(); !contains(text, "Aborting") {
		t.Errorf("reply = %q", text)
	}
}

func TestHandle_UnknownCommandFallsBackToPi(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	gw.commandOK = true
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "/compact summarize please")
	if err := b.Handle(context.Background(), "id-compact", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	b.Wait()
	if len(gw.commands) != 1 || gw.commands[0] != "/compact summarize please" {
		t.Errorf("commands = %#v, want the passthrough to reach Pi", gw.commands)
	}
	if gw.promptCount() != 0 {
		t.Errorf("a command must not also be sent as a prompt")
	}
	_ = chat
}

func TestHandle_ImageAttachmentIsForwarded(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := fixtureBytes(t, "image_message.json")
	ev, err := chatmsg.Parse(raw)
	if err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	if len(ev.Attachments) == 0 {
		t.Fatalf("fixture has no attachments")
	}
	ref := ev.Attachments[0].ResourceRef
	png, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
	chat.mu.Lock()
	chat.downloads[ref] = png
	chat.mu.Unlock()

	if err := b.Handle(context.Background(), "id-img", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if gw.promptCount() != 1 {
		t.Fatalf("prompts = %d, want 1", gw.promptCount())
	}
	prompt := gw.lastPrompt()
	if len(prompt.Images) != 1 {
		t.Fatalf("images = %d, want 1 (ref %q)", len(prompt.Images), ref)
	}
	if prompt.Images[0].MimeType != "image/png" {
		t.Errorf("mimeType = %q", prompt.Images[0].MimeType)
	}
	if got, _ := base64.StdEncoding.DecodeString(prompt.Images[0].Data); len(got) != len(png) {
		t.Errorf("image bytes = %d, want %d", len(got), len(png))
	}
	gw.settle(prompt.ID, "a picture of a thing")
	b.Wait()
}

func TestSniffImageType(t *testing.T) {
	png, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
	if got := sniffImageType(png); got != "image/png" {
		t.Errorf("sniffImageType(png) = %q, want image/png", got)
	}
	if got := sniffImageType([]byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`)); got != "" {
		t.Errorf("sniffImageType(svg) = %q, want refused", got)
	}
	if got := sniffImageType([]byte("plain text")); got != "" {
		t.Errorf("sniffImageType(text) = %q, want refused", got)
	}
}

// An attachment whose event and download header both omit the content type is forwarded on its own
// bytes: the bytes are the one thing the attachment cannot lose, and a PNG carries its magic for
// exactly this case.
func TestHandle_ImageWithMissingContentTypeStillForwarded(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := fixtureBytes(t, "image_message.json")
	raw = bytes.Replace(raw, []byte(`"contentType":"image/png"`), []byte(`"contentType":""`), 1)
	ev, err := chatmsg.Parse(raw)
	if err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	if len(ev.Attachments) == 0 {
		t.Fatal("fixture has no attachments")
	}
	png, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
	chat.mu.Lock()
	chat.downloads[ev.Attachments[0].ResourceRef] = png
	chat.downloadType = pointer("")
	chat.mu.Unlock()
	if err := b.Handle(context.Background(), "id-sniff", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	prompt := gw.lastPrompt()
	if len(prompt.Images) != 1 {
		t.Fatalf("images = %d, want 1 (%s)", len(prompt.Images), prompt.Text)
	}
	if prompt.Images[0].MimeType != "image/png" {
		t.Errorf("mimeType = %q, want image/png", prompt.Images[0].MimeType)
	}
	if got, _ := base64.StdEncoding.DecodeString(prompt.Images[0].Data); len(got) != len(png) {
		t.Errorf("image bytes = %d, want %d", len(got), len(png))
	}
	gw.settle(prompt.ID, "ok")
	b.Wait()
}

func pointer(v string) *string { return &v }

// An attachment we cannot download must not swallow the message: the text still reaches Pi with a
// note, because "here is a photo" with no complaint is worse than "here is a photo (unreadable)".
func TestHandle_UndownloadableAttachmentStillPrompts(t *testing.T) {
	b, _, gw := newTestBridge(t)
	raw := fixtureBytes(t, "image_message.json")
	if err := b.Handle(context.Background(), "id-badimg", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	prompt := gw.lastPrompt()
	if !contains(prompt.Text, "couldn't read attachment") {
		t.Errorf("prompt = %q, want a note about the failed attachment", prompt.Text)
	}
	gw.settle(prompt.ID, "ok")
	b.Wait()
}

func TestHandle_AddedToSpaceGreets(t *testing.T) {
	b, chat, _ := newTestBridge(t)
	if err := b.Handle(context.Background(), "id-add", fixtureBytes(t, "dm_added.json")); err != nil {
		t.Fatalf("handle: %v", err)
	}
	text, opts, ok := chat.lastPost()
	if !ok {
		t.Fatalf("no greeting posted")
	}
	if opts.Space != "spaces/m4d90aAAAAE" {
		t.Errorf("greeting space = %q", opts.Space)
	}
	if !contains(text, "@pi-chat") {
		t.Errorf("greeting = %q, want usage hint", text)
	}
}

func TestHandle_GatewayUnreachableReplies(t *testing.T) {
	b, chat, _ := newTestBridge(t)
	gwDown := &deadGateway{}
	b.gw = gwDown
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "anyone there?")
	if err := b.Handle(context.Background(), "id-dead", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	b.Wait()
	text, _, ok := chat.lastPost()
	if !ok || !contains(text, "Couldn't reach Pi") {
		t.Errorf("expected an honest failure reply, got %q ok=%v", text, ok)
	}
}

func TestHandle_TurnVanishesReportsRestart(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "gone")
	if err := b.Handle(context.Background(), "id-gone", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	id := gw.lastPrompt().ID
	gw.mu.Lock()
	delete(gw.turns, id)
	gw.mu.Unlock()
	b.Wait()
	bubble := chat.nameOf(b.cfg.Eyes)
	text, ok := chat.patchOf(bubble)
	if !ok || !contains(text, "no record of that turn") {
		t.Errorf("expected the restart notice in the status bubble, got %q ok=%v", text, ok)
	}
	if len(chat.deletedNames()) != 0 {
		t.Errorf("a failed turn must leave its notice visible, not delete it: %v", chat.deletedNames())
	}
}

func TestHandle_AbortedTurn(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "stop that")
	if err := b.Handle(context.Background(), "id-abort", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	id := gw.lastPrompt().ID
	gw.setTurn(id, gateway.Turn{ID: id, Status: "aborted", Text: "partial work"})
	b.Wait()
	text, ok := chat.patchOf(chat.nameOf(b.cfg.Eyes))
	if !ok || !contains(text, "Stopped") {
		t.Errorf("abort notice = %q (found=%v)", text, ok)
	}
	if len(chat.deletedNames()) != 0 {
		t.Errorf("abort notice should stay visible: %v", chat.deletedNames())
	}
}

// An error is a ❌ line on the bubble, not a paragraph about the bridge.
func TestHandle_ErrorTurnShowsCrossNotice(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "explode")
	if err := b.Handle(context.Background(), "id-err", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	id := gw.lastPrompt().ID
	gw.setTurn(id, gateway.Turn{ID: id, Status: "error", Error: "model upstream died"})
	b.Wait()
	text, ok := chat.patchOf(chat.nameOf(b.cfg.Eyes))
	if !ok || !strings.HasPrefix(text, "❌") {
		t.Errorf("error notice = %q (found=%v), want it to start with the cross", text, ok)
	}
	if !contains(text, "model upstream died") {
		t.Errorf("error notice should carry the reason: %q", text)
	}
}

func TestHandle_MaxWaitExpiry(t *testing.T) {
	b, chat, _ := newTestBridge(t)
	b.cfg.MaxWait = 120 * time.Millisecond
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "forever")
	if err := b.Handle(context.Background(), "id-wait", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	// Never settle.
	time.Sleep(400 * time.Millisecond)
	b.Wait()
	chat.mu.Lock()
	defer chat.mu.Unlock()
	if len(chat.patches) == 0 {
		t.Fatalf("expected the watch to finish the status bubble it posted")
	}
	var last string
	for _, v := range chat.patches {
		last = v
	}
	if !strings.Contains(last, "stopped watching") {
		t.Errorf("final patch = %q, want a give-up notice", last)
	}
	if !strings.Contains(last, "/stop") {
		t.Errorf("give-up notice should tell the user how to intervene: %q", last)
	}
}

// Chat caps a message at 32,000 characters (measured in spike/FINDINGS.md), so a long Pi answer has to
// arrive as follow-up messages in the same thread, each with its own deterministic custom id.
func TestSend_ChunksLongAnswer(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	b.cfg.MaxChars = 500
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "tell me a very long story")
	if err := b.Handle(context.Background(), "id-chunk", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	id := gw.lastPrompt().ID
	long := strings.Repeat("a sentence that goes on and on for a while. ", 40)
	gw.settle(id, long)
	b.Wait()

	chat.mu.Lock()
	posts := chat.posts
	ids := map[string]bool{}
	for _, post := range posts {
		ids[post.opts.ClientID] = true
		if post.opts.Thread == "" {
			t.Errorf("a chunk lost the thread: %+v", post.opts)
		}
		if post.opts.Space != "spaces/m4d90aAAAAE" {
			t.Errorf("a chunk went to the wrong space: %+v", post.opts)
		}
	}
	chat.mu.Unlock()

	if len(ids) != len(posts) {
		t.Errorf("client ids collided across chunks: %d unique for %d posts", len(ids), len(posts))
	}
	if len(posts) < 4 {
		t.Fatalf("posts = %d, want eyes + at least 3 chunks of a 1759 character answer at MaxChars=500", len(posts))
	}
	if !hasName(chat.deletedNames(), chat.nameOf(b.cfg.Eyes)) {
		t.Errorf("status bubble left behind after a chunked answer")
	}

	// Reassemble the story to prove nothing was dropped. Chunking trims boundary whitespace and adds
	// continuation headers, so compare collapsed text rather than bytes.
	chat.mu.Lock()
	var pieces []string
	for _, post := range chat.posts {
		if post.text == b.cfg.Eyes {
			continue
		}
		pieces = append(pieces, dropContinued(post.text))
		if len([]rune(post.text)) > b.cfg.MaxChars+40 {
			t.Errorf("a chunk is over the limit: %d runes", len([]rune(post.text)))
		}
	}
	chat.mu.Unlock()

	if got, want := collapse(strings.Join(pieces, " ")), collapse(long); got != want {
		t.Errorf("reassembled story differs from the answer:\n got %d chars: %s...\nwant %d chars", len(got), firstChars(got, 60), len(want))
	}
	// Only overflow parts carry a header, so the first chunk must read as the answer.
	if strings.HasPrefix(pieces[0], "*(continued") {
		t.Errorf("first chunk carries a continuation header: %q", firstChars(pieces[0], 40))
	}
}

// A redelivery must not stack a second status bubble on the same turn: Chat refuses the duplicate
// client- id, and the bridge recovers the bubble it already posted by looking that id up.
func TestStatusBubble_DuplicatePostIsReused(t *testing.T) {
	b, chat, _ := newTestBridge(t)
	w := &watch{
		turnID:   "deadbeef",
		space:    "spaces/m4d90aAAAAE",
		thread:   "spaces/m4d90aAAAAE/threads/abc",
		replyID:  clientID("reply-deadbeef"),
		statusID: clientID("status-deadbeef"),
	}
	first := b.openStatus(w)
	if first == "" {
		t.Fatalf("no status bubble posted")
	}
	second := b.openStatus(w)
	if second != first {
		t.Errorf("redelivery created a second bubble %q instead of reusing %q", second, first)
	}
	if chat.postCount() != 1 {
		t.Errorf("posts = %d, want 1", chat.postCount())
	}

	// StatusMode=none means the user asked for no status at all, and nothing is posted.
	b.cfg.StatusMode = "none"
	if got := b.openStatus(&watch{turnID: "other", space: "spaces/m4d90aAAAAE", statusID: clientID("status-other")}); got != "" {
		t.Errorf("StatusMode=none still posted %q", got)
	}
	// Eyes=none is the other way to ask for the same thing.
	b.cfg.StatusMode = "bubble"
	b.cfg.Eyes = glyphOrNone("none")
	if b.cfg.Eyes != "" {
		t.Errorf("glyphOrNone(\"none\") = %q, want disabled", b.cfg.Eyes)
	}
	if got := b.openStatus(&watch{turnID: "third", space: "spaces/m4d90aAAAAE", statusID: clientID("status-third")}); got != "" {
		t.Errorf("Eyes=none still posted %q", got)
	}
}

// dropContinued removes the "(continued n/m)" header the bridge adds to overflow messages.
func dropContinued(text string) string {
	if strings.HasPrefix(text, "*(continued") {
		if i := strings.Index(text, "*\n\n"); i >= 0 {
			return text[i+3:]
		}
	}
	return text
}

func collapse(text string) string { return strings.Join(strings.Fields(text), " ") }

func hasName(names []string, want string) bool {
	for _, n := range names {
		if n == want {
			return true
		}
	}
	return false
}

func firstChars(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

func TestNormalizeImageType(t *testing.T) {
	cases := map[string]string{
		"image/png":                "image/png",
		"image/jpeg; charset=x":    "image/jpeg",
		"IMAGE/WebP":               "image/webp",
		"application/pdf":          "",
		"":                         "",
		"text/plain":               "",
		"image/svg+xml":            "",
		"image/heic":               "",
		"application/octet-stream": "",
	}
	for in, want := range cases {
		if got := normalizeImageType(in); got != want {
			t.Errorf("normalizeImageType(%q) = %q, want %q", in, got, want)
		}
	}
}

// A plain message and a /steer are different things and Pi needs to be told which one it is getting.
func TestHandle_DeliveryModeFollowsTheCommand(t *testing.T) {
	b, _, gw := newTestBridge(t)
	if err := b.Handle(context.Background(), "id-plain", withText(t, fixtureBytes(t, "dm_message.json"), "check the disk")); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if got := gw.lastPrompt().DeliverAs; got != "followUp" {
		t.Errorf("plain message DeliverAs = %q, want followUp so it queues behind any run in progress", got)
	}

	steer := withText(t, fixtureBytes(t, "dm_message.json"), "/steer use the other branch")
	steer = withMessageName(t, steer, "spaces/m4d90aAAAAE/messages/steer0000001.steer0000001")
	if err := b.Handle(context.Background(), "id- steer", steer); err != nil {
		t.Fatalf("handle steer: %v", err)
	}
	if got := gw.lastPrompt().DeliverAs; got != "steer" {
		t.Errorf("/steer DeliverAs = %q, want steer", got)
	}

	queue := withText(t, fixtureBytes(t, "dm_message.json"), "/queue second thing")
	queue = withMessageName(t, queue, "spaces/m4d90aAAAAE/messages/queue0000001.queue0000001")
	if err := b.Handle(context.Background(), "id-queue", queue); err != nil {
		t.Fatalf("handle queue: %v", err)
	}
	if got := gw.lastPrompt().DeliverAs; got != "followUp" {
		t.Errorf("/queue DeliverAs = %q, want followUp", got)
	}
	b.Wait()
}

// The bug this pins: two Chat prompts folded into one run used to each post that run's answer, so the
// thread got the same reply twice. Only the first watch to reach the turn posts.
func TestHandle_FoldedPromptsShareOneAnswer(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	b.cfg.PollInterval = 5 * time.Millisecond
	gw.foldInto = "run-in-progress"

	first := withText(t, fixtureBytes(t, "dm_message.json"), "count from one to five")
	if err := b.Handle(context.Background(), "fold-1", first); err != nil {
		t.Fatalf("handle first: %v", err)
	}
	second := withText(t, fixtureBytes(t, "dm_message.json"), "/steer stop, talk about trains instead")
	second = withMessageName(t, second, "spaces/m4d90aAAAAE/messages/steer0000002.steer0000002")
	if err := b.Handle(context.Background(), "fold-2", second); err != nil {
		t.Fatalf("handle second: %v", err)
	}

	// settle() keeps the inputs the fake appended when both prompts folded in, which is what the bridge
	// uses to tell "this answer is ours" from "some other run settled".
	gw.setTurn("run-in-progress", gateway.Turn{
		ID:     "run-in-progress",
		Status: "settled",
		Text:   "trains: one, two, three",
		Last:   "trains: one, two, three",
		Inputs: []gateway.Input{{ID: gw.prompts[0].ID}, {ID: gw.prompts[1].ID}},
	})
	b.Wait()

	if n := countPostsContaining(chat.allPosts(), "trains: one, two, three"); n != 1 {
		t.Errorf("answer posted %d times, want exactly 1 (posts: %v)", n, chat.allPosts())
	}
}

// A settled turn that does not carry our prompt is not our answer. Posting it would attribute somebody
// else's run to this user's message; saying nothing would look like the message was ignored.
func TestFinish_DoesNotDeliverAnAnswerThatIsNotOurs(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	w := &watch{
		promptID: "mine",
		turnID:   "somebody-elses-run",
		space:    "spaces/m4d90aAAAAE",
		thread:   "spaces/m4d90aAAAAE/threads/abc",
		replyID:  clientID("reply-mine"),
		statusID: clientID("status-mine"),
	}
	gw.setTurn("somebody-elses-run", gateway.Turn{
		ID:     "somebody-elses-run",
		Status: "settled",
		Text:   "an answer to a different question",
		Last:   "an answer to a different question",
		Inputs: []gateway.Input{{ID: "not-mine"}},
	})
	b.finish(w, "", gw.turns["somebody-elses-run"], time.Second)

	if n := countPostsContaining(chat.allPosts(), "an answer to a different question"); n != 0 {
		t.Errorf("posted another run's answer %d times: %v", n, chat.allPosts())
	}
	if n := countPostsContaining(chat.allPosts(), "without picking your message up"); n != 1 {
		t.Errorf("dropped-message notice posted %d times, want 1: %v", n, chat.allPosts())
	}
}

// The room leak, pinned. Measured 2026-12-01T03:53:58Z: turn cd71411570e1e483 - Amy's question about
// Minecraft in a room shared with Ed - settled with 601 characters of closure prose that had been written
// for a home-ops wake, because Pi merged her queued message into the run that wake had started. A run has
// one final block and it belongs to one thing; when that thing is not the person in front of whom it would
// land, the bridge keeps quiet. Silence costs a resend. A wrong relay costs the room a message nobody asked
// for, and this is how it reads to them: "Wtf is with this robot butting in all the time".
func TestFinish_DoesNotRelayAMachineRunIntoARoom(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	w := &watch{
		promptID: "amyq1234567890ab",
		turnID:   "amyq1234567890ab",
		space:    "spaces/qi7VbgAAAAE",
		thread:   "spaces/qi7VbgAAAAE/threads/yvEfC0lOth4",
		replyID:  clientID("reply-amyq1234567890ab"),
		statusID: clientID("status-amyq1234567890ab"),
	}
	internal := "home-ops' re-sync is closed - verified independently: investigator.md in pods pi-bot/maclet"
	gw.setTurn("amyq1234567890ab", gateway.Turn{
		ID:     "amyq1234567890ab",
		Status: "settled",
		Origin: "peer",
		Text:   internal,
		Last:   internal,
		Inputs: []gateway.Input{{ID: "amyq1234567890ab", Text: "Where did we land on the Minecraft thing?"}},
	})
	b.finish(w, "spaces/qi7VbgAAAAE/messages/bubble-1", gw.turns["amyq1234567890ab"], time.Minute)

	if n := countPostsContaining(chat.allPosts(), "re-sync is closed"); n != 0 {
		t.Errorf("relayed a teammate closure into a room %d times: %v", n, chat.allPosts())
	}
	if got, _ := chat.patchOf("spaces/qi7VbgAAAAE/messages/bubble-1"); got != "\U0001f44d" {
		t.Errorf("status bubble = %q, want the glyph retired quietly rather than left on \U0001f914", got)
	}
}

// The DM half of the rule, and it is the opposite of the room half. Measured 2026-12-01T09:38:41Z: turn
// c8c833544ce0cf20 came back `origin":"pulse","chars":697,"dm":true,"personAsked":true`, and the person on
// the other end got a bubble telling him to resend his own question. A direct message has one reader; when
// that reader's message is in the run, the answer ships even if the run also carried machine work, because
// there is nobody in front of whom it could be an interruption.
func TestFinish_APersonsQuestionInADirectMessageIsNeverLeftWithSilence(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	w := &watch{
		promptID: "dmq1234567890abcd",
		turnID:   "dmq1234567890abcd",
		space:    "spaces/m4d90aAAAAE",
		thread:   "spaces/m4d90aAAAAE/threads/dm1",
		replyID:  clientID("reply-dmq1234567890abcd"),
		statusID: clientID("status-dmq1234567890abcd"),
		dm:       true,
	}
	answer := "back on 05:59, front right 06:00, front left 06:01"
	gw.setTurn("dmq1234567890abcd", gateway.Turn{
		ID:     "dmq1234567890abcd",
		Status: "settled",
		Origin: "pulse",
		Text:   answer,
		Last:   answer,
		Inputs: []gateway.Input{{ID: "dmq1234567890abcd", Text: "get the back bank into the same shape as the front"}},
	})
	b.finish(w, "spaces/m4d90aAAAAE/messages/bubble-2", gw.turns["dmq1234567890abcd"], time.Minute)

	if n := countPostsContaining(chat.allPosts(), "front left 06:01"); n != 1 {
		t.Errorf("silenced a person's own answer in a DM %d times, want it relayed once: %v", n, chat.allPosts())
	}
	if n := countPostsContaining(chat.allPosts(), "mid-job for a teammate"); n != 0 {
		t.Errorf("told a waiting person a teammate had priority %d times, want 0: %v", n, chat.allPosts())
	}
}

// The room half, tightened: a gateway that reports a mixed run now silences the room even when the origin
// says a person opened it, because one final block cannot answer both the person and the wake.
func TestFinish_AMixedRunStaysQuietInARoomEvenWhenAPersonOpenedIt(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	w := &watch{
		promptID: "roomq1234567890a",
		turnID:   "roomq1234567890a",
		space:    "spaces/qi7VbgAAAAE",
		thread:   "spaces/qi7VbgAAAAE/threads/mix1",
		replyID:  clientID("reply-roomq1234567890a"),
		statusID: clientID("status-roomq1234567890a"),
	}
	internal := "home-ops' re-sync is closed - verified independently"
	gw.setTurn("roomq1234567890a", gateway.Turn{
		ID:     "roomq1234567890a",
		Status: "settled",
		Origin: "human",
		Mixed:  true,
		Text:   internal,
		Last:   internal,
		Inputs: []gateway.Input{{ID: "roomq1234567890a", Text: "Where did we land on the Minecraft thing?"}},
	})
	b.finish(w, "spaces/qi7VbgAAAAE/messages/bubble-mix", gw.turns["roomq1234567890a"], time.Minute)

	if n := countPostsContaining(chat.allPosts(), "re-sync is closed"); n != 0 {
		t.Errorf("relayed a mixed run's block into a room %d times: %v", n, chat.allPosts())
	}
	if got, _ := chat.patchOf("spaces/qi7VbgAAAAE/messages/bubble-mix"); got != "\U0001f44d" {
		t.Errorf("status bubble = %q, want the glyph retired quietly", got)
	}
}

// The gate must not swallow the ordinary case: a person asked, a run answered, the answer is posted.
func TestFinish_RelayOfAHumanOriginTurnIsUntouched(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	w := &watch{
		promptID: "okq1234567890abcd",
		turnID:   "okq1234567890abcd",
		space:    "spaces/qi7VbgAAAAE",
		thread:   "spaces/qi7VbgAAAAE/threads/ok1",
		replyID:  clientID("reply-okq1234567890abcd"),
		statusID: clientID("status-okq1234567890abcd"),
	}
	answer := "Bedrock works through Geyser on the Java server at 192.168.1.111:19132."
	gw.setTurn("okq1234567890abcd", gateway.Turn{
		ID:     "okq1234567890abcd",
		Status: "settled",
		Origin: "human",
		Text:   answer,
		Last:   answer,
		Inputs: []gateway.Input{{ID: "okq1234567890abcd", Text: "is it possible on the tablet?"}},
	})
	b.finish(w, "", gw.turns["okq1234567890abcd"], time.Minute)

	if n := countPostsContaining(chat.allPosts(), "Geyser"); n != 1 {
		t.Errorf("relayed the human turn's answer %d times, want 1: %v", n, chat.allPosts())
	}
}

// A gateway that predates the origin field reports "", and must not be read as machine work: the relay rule
// may only ever silence runs it can positively identify as nobody-asked-about.
func TestFinish_AGatewayWithNoOriginFieldStillRelays(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	w := &watch{
		promptID: "oldq1234567890abc",
		turnID:   "oldq1234567890abc",
		space:    "spaces/qi7VbgAAAAE",
		thread:   "spaces/qi7VbgAAAAE/threads/old1",
		replyID:  clientID("reply-oldq1234567890abc"),
		statusID: clientID("status-oldq1234567890abc"),
	}
	answer := "the sprinklers finished at 06:36"
	gw.setTurn("oldq1234567890abc", gateway.Turn{
		ID: "oldq1234567890abc", Status: "settled", Text: answer, Last: answer,
		Inputs: []gateway.Input{{ID: "oldq1234567890abc", Text: "did the left bank run?"}},
	})
	b.finish(w, "", gw.turns["oldq1234567890abc"], time.Minute)

	if n := countPostsContaining(chat.allPosts(), "sprinklers finished"); n != 1 {
		t.Errorf("an upgrade of only the gateway silenced people's answers %d times: %v", n, chat.allPosts())
	}
}

// The knob that goes back to the old behaviour, so the rule is a decision and not a constant.
// A run started by somebody at the keyboard is a human run, even when a Chat message folded into it: the
// person in the DM is waiting on an answer, and the suppression message blames a teammate who was never
// involved. Only the four machine origins (peer, pulse, schedule, resume) and "unknown" may silence a relay.
func TestFinish_APaneRunThatCarriedAChatMessageStillRelays(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	w := &watch{
		promptID: "pneq1234567890abc",
		turnID:   "pneq1234567890abc",
		space:    "spaces/m4d90aAAAAE",
		dm:       true,
		replyID:  clientID("reply-pneq1234567890abc"),
		statusID: clientID("status-pneq1234567890abc"),
	}
	answer := "the gate verdicts are in decisions.log on the volume"
	gw.setTurn("pneq1234567890abc", gateway.Turn{
		ID: "pneq1234567890abc", Status: "settled", Origin: "pane",
		Text: answer, Last: answer,
		Inputs: []gateway.Input{{ID: "pneq1234567890abc", Text: "where do verdicts go?"}},
	})
	b.finish(w, "", gw.turns["pneq1234567890abc"], time.Minute)

	if n := countPostsContaining(chat.allPosts(), "decisions.log"); n != 1 {
		t.Errorf("relayed the pane run's answer %d times, want 1: %v", n, chat.allPosts())
	}
	if n := countPostsContaining(chat.allPosts(), "mid-job for a teammate"); n != 0 {
		t.Errorf("told a waiting person a teammate had priority %d times, want 0: %v", n, chat.allPosts())
	}
}

func TestFinish_RelayModeOffRelaysWhateverSettles(t *testing.T) {
	chat := &fakeChat{downloads: map[string][]byte{}}
	gw := &fakeGateway{turns: map[string]gateway.Turn{}, state: gateway.State{Idle: true}}
	cfg := fastConfig()
	cfg.RelayMode = "off"
	b := New(chat, gw, cfg, slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelError})))
	w := &watch{
		promptID: "offq1234567890abc",
		turnID:   "offq1234567890abc",
		space:    "spaces/qi7VbgAAAAE",
		thread:   "spaces/qi7VbgAAAAE/threads/off1",
		replyID:  clientID("reply-offq1234567890abc"),
		statusID: clientID("status-offq1234567890abc"),
	}
	internal := "home-ops' re-sync is closed - verified independently"
	gw.setTurn("offq1234567890abc", gateway.Turn{
		ID: "offq1234567890abc", Status: "settled", Origin: "peer", Text: internal, Last: internal,
		Inputs: []gateway.Input{{ID: "offq1234567890abc", Text: "Where did we land on the Minecraft thing?"}},
	})
	b.finish(w, "", gw.turns["offq1234567890abc"], time.Minute)

	if n := countPostsContaining(chat.allPosts(), "re-sync is closed"); n != 1 {
		t.Errorf("PI_CHAT_RELAY_MODE=off should relay as before, got %d posts: %v", n, chat.allPosts())
	}
}

func TestRelayModeDefaultsToStrictAndIgnoresTypos(t *testing.T) {
	if got := DefaultConfig().RelayMode; got != "strict" {
		t.Errorf("default RelayMode = %q, want strict: the safe side of a missing pod env var", got)
	}
	for _, in := range []string{"", "STRICT", "strict "} {
		if got := (Config{RelayMode: in}).withDefaults().RelayMode; got != "strict" {
			t.Errorf("withDefaults(%q) = %q, want strict", in, got)
		}
	}
	// A typo lands on strict on purpose: the failure mode of a typo here is a quiet bridge, and the failure
	// mode of a typo in the other direction is unasked-for text in front of people.
	for _, in := range []string{"typo", "strict-ish", ""} {
		if got := (Config{RelayMode: in}).withDefaults().RelayMode; got != "strict" {
			t.Errorf("withDefaults(%q) = %q, want strict", in, got)
		}
	}
	if got := (Config{RelayMode: "off"}).withDefaults().RelayMode; got != "off" {
		t.Errorf("withDefaults(off) = %q, want off", got)
	}
}

// Ed's ask on 2026-12-01T04:45Z, as a per-space switch rather than a global one: "reconfigure yourself or
// make a code change such that you stay out of this channel for now". The mute is decided at ingress, so
// nothing downstream can undo it - no gate call, no context read, no prompt, no glyph, and no answer.
// A mention is not an exception: answering an @ in a room the bot was told to leave is the bot speaking in
// that room, which is the thing that was asked to stop.
func TestHandle_MutedSpaceTakesNothingEvenWhenMentioned(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	b.cfg.Allowlist = append(b.cfg.Allowlist, "member@example.com")
	b.cfg.Silent = map[string]bool{"spaces/qi7VbgAAAAE": true}
	if err := b.Handle(context.Background(), "id-muted-mention", fixtureBytes(t, "room_mention.json")); err != nil {
		t.Fatalf("handle: %v", err)
	}
	b.Wait()
	if gw.promptCount() != 0 {
		t.Errorf("a muted space forwarded %d prompts, want 0", gw.promptCount())
	}
	if chat.postCount() != 0 {
		t.Errorf("a muted space got %d posts, want 0: %v", chat.postCount(), chat.allPosts())
	}
}

// The point of per-space over global: PI_CHAT_ALLOW_GROUP-style switches shut every room, and the ask was
// for one. The DM of the person who asked must keep working while the room is muted.
func TestHandle_MutingOneSpaceLeavesTheDMWorking(t *testing.T) {
	b, chat, gw := newTestBridge(t)
	b.cfg.Silent = map[string]bool{"spaces/qi7VbgAAAAE": true}
	raw := withText(t, fixtureBytes(t, "dm_message.json"), "is the deploy up?")
	if err := b.Handle(context.Background(), "id-dm-while-room-muted", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	prompt := gw.lastPrompt()
	if prompt.ID == "" {
		b.Wait()
		t.Fatalf("the DM stopped working along with the muted room: prompts=%d", gw.promptCount())
	}
	gw.settle(prompt.ID, "yes, pinned and healthy")
	b.Wait()
	if text, _, ok := chat.lastPost(); !ok || text != "yes, pinned and healthy" {
		t.Errorf("DM answer = %q (ok=%v), want it delivered while the other space is muted", text, ok)
	}
}

// A mute list is written by a human in a ConfigMap. An empty entry must not match the spaces that have no
// id, which would silence the bot everywhere, and padding must not make a real entry miss.
func TestSilentSpacesAreTrimmedAndAnEmptyNameMutesNothing(t *testing.T) {
	d := (Config{SilentSpaces: []string{" spaces/qi7VbgAAAAE ", "", "   "}}).withDefaults()
	if !d.Silent["spaces/qi7VbgAAAAE"] {
		t.Errorf("padded entry did not survive withDefaults: %#v", d.Silent)
	}
	if _, ok := d.Silent[""]; ok {
		t.Errorf("an empty entry became a mute-everything rule: %#v", d.Silent)
	}
	chat := &fakeChat{downloads: map[string][]byte{}}
	gwc := &fakeGateway{turns: map[string]gateway.Turn{}, state: gateway.State{Idle: true}}
	b := New(chat, gwc, (Config{SilentSpaces: []string{""}}).withDefaults(), nil)
	if b.silent("") {
		t.Errorf("an empty space id matched the mute list")
	}
	if b.silent("spaces/qi7VbgAAAAE") {
		t.Errorf("a mute list of one empty entry muted a real space")
	}
}

// The shipped message protocol, pinned. Changing the default is a decision about what Ed sees in a
// thread, so it has to be made here rather than by accident.
func TestDefaultMessageProtocol(t *testing.T) {
	d := DefaultConfig()
	if d.StatusMode != "patch" {
		t.Errorf("StatusMode = %q, want patch (one message carries 👀 -> 🤔 -> answer)", d.StatusMode)
	}
	if d.Eyes != "\U0001f440" || d.Thinking != "\U0001f914" {
		t.Errorf("glyphs = %q/%q, want eyes and thinking", d.Eyes, d.Thinking)
	}
	if d.MaxChars > 32000 || d.MaxChars < 20000 {
		t.Errorf("MaxChars = %d, want headroom under Chat's measured 32,000 character cap", d.MaxChars)
	}
	if len(d.Allowlist) != 0 {
		t.Errorf("default allowlist is not empty: %v", d.Allowlist)
	}
	if !d.RequireMentionInRooms {
		t.Error("rooms must require a mention by default")
	}
	if d.DeliverAs != "followUp" {
		t.Errorf("DeliverAs = %q, want followUp: a message sent mid-run should get its own answer", d.DeliverAs)
	}
	if q := (Config{DeliverAs: "bogus"}).withDefaults(); q.DeliverAs != "followUp" {
		t.Errorf("unknown DeliverAs survived as %q", q.DeliverAs)
	}
	if q := (Config{DeliverAs: "followup"}).withDefaults(); q.DeliverAs != "followUp" {
		t.Errorf("DeliverAs %q not normalised to the gateway's spelling %q", "followup", q.DeliverAs)
	}
	// An unset StatusMode must not silently become "none".
	got := (Config{PollInterval: time.Second}).withDefaults()
	if got.StatusMode != "patch" || got.Eyes == "" {
		t.Errorf("withDefaults emptied the protocol: mode=%q eyes=%q", got.StatusMode, got.Eyes)
	}
	if bad := (Config{StatusMode: "bananas"}).withDefaults(); bad.StatusMode != "patch" {
		t.Errorf("unknown StatusMode survived as %q", bad.StatusMode)
	}
}

func TestClientIDRules(t *testing.T) {
	id := clientID("reply-spaces/m4d90aAAAAE/messages/abc.abc")
	if len(id) > 63 {
		t.Errorf("client id %q is %d chars, Chat allows 63", id, len(id))
	}
	if id[:7] != "client-" {
		t.Errorf("client id %q must begin with client-", id)
	}
	for _, r := range id {
		if !(r >= 'a' && r <= 'z') && !(r >= '0' && r <= '9') && r != '-' {
			t.Errorf("client id %q contains %q, Chat allows only lowercase alphanumerics and hyphens", id, r)
			break
		}
	}
	if clientID("a") == clientID("b") {
		t.Errorf("client ids collide")
	}
}

type deadGateway struct{}

func (d *deadGateway) Prompt(context.Context, gateway.PromptRequest) (gateway.PromptResponse, error) {
	return gateway.PromptResponse{}, fmt.Errorf("dial tcp 127.0.0.1:8090: connect: connection refused")
}
func (d *deadGateway) Turn(context.Context, string) (gateway.Turn, error) {
	return gateway.Turn{}, fmt.Errorf("connection refused")
}
func (d *deadGateway) Abort(context.Context) error { return fmt.Errorf("connection refused") }
func (d *deadGateway) Command(context.Context, string, string) error {
	return fmt.Errorf("connection refused")
}
func (d *deadGateway) State(context.Context) (gateway.State, error) {
	return gateway.State{}, fmt.Errorf("connection refused")
}
func (d *deadGateway) Commands(context.Context) ([]gateway.Command, error) {
	return nil, fmt.Errorf("connection refused")
}

func contains(haystack, needle string) bool { return strings.Contains(haystack, needle) }

func TestFinalText_RejectsLeakedToolCallMarkup(t *testing.T) {
	// Exactly what reached the Chat thread on 2026-11-20.
	leaked := "<tool_call> <function=memory_recover_placeholder> </function> </tool_call>"
	if got := finalText(gateway.Turn{Status: "settled", Text: leaked, AnswerRejected: leaked}); strings.Contains(got, "tool_call") {
		t.Fatalf("leaked scaffolding was posted to Chat: %q", got)
	} else if !strings.Contains(got, "tool-call scaffolding") {
		t.Fatalf("expected an honest empty-answer notice, got %q", got)
	}

	// An answer that quotes tool syntax on purpose must survive intact.
	quoted := "Call `reload_pi` at the end of your turn — it looks like <tool_call><function=reload_pi></function> — and it reloads extensions."
	got := finalText(gateway.Turn{Status: "settled", Text: quoted})
	if !strings.Contains(got, "reload_pi") || !strings.Contains(got, "reloads extensions") {
		t.Fatalf("a real answer that mentions tool syntax got mangled: %q", got)
	}

	// Markup wrapped around a genuine answer keeps the prose.
	mixed := finalText(gateway.Turn{Status: "settled", Text: "<tool_call>\n<function=lookup>\n</function>\n</tool_call>\nThe bridge is running on digest a467ba20."})
	if !strings.Contains(mixed, "digest a467ba20") || strings.Contains(mixed, "tool_call") {
		t.Fatalf("prose should be kept and markup dropped, got %q", mixed)
	}

	// An aborted turn whose only text was scaffolding still reports the stop cleanly.
	if stopped := finalText(gateway.Turn{Status: "aborted", Text: leaked, AnswerRejected: leaked}); stopped != "⏹ Stopped." {
		t.Fatalf("aborted turn leaked scaffolding: %q", stopped)
	}
}

type gateCall struct {
	flow, summary, sender, message string
	// transcript is what the conversation window rendered to; tests assert on it because "the gate saw
	// the room" is the behaviour being added, and it is invisible in the answer.
	transcript string
}

type fakeGate struct {
	mu        sync.Mutex
	answers   map[string]string
	errs      map[string]error
	calls     []gateCall
	warms     int
	keepWarms int
}

func (g *fakeGate) Warm(_ context.Context) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.warms++
	return nil
}

func (g *fakeGate) KeepWarm(_ context.Context) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.keepWarms++
	return nil
}

func (g *fakeGate) warmCounts() (int, int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.warms, g.keepWarms
}

func (g *fakeGate) Classify(_ context.Context, req chatgate.Request) (string, string, time.Duration, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.calls = append(g.calls, gateCall{flow: req.Flow, summary: req.Summary, sender: req.Sender, message: req.Message, transcript: req.Transcript})
	if err := g.errs[req.Flow]; err != nil {
		return "", "", 0, err
	}
	return g.answers[req.Flow], "prompt:" + req.Flow, 0, nil
}

func (g *fakeGate) callsFor(flow string) []gateCall {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []gateCall
	for _, call := range g.calls {
		if call.flow == flow {
			out = append(out, call)
		}
	}
	return out
}

func gateEvent(dm, mentioned bool) *chatmsg.Event {
	return &chatmsg.Event{
		Kind: chatmsg.KindMessage, Space: "spaces/test", Thread: "spaces/test/threads/thread-1",
		SpaceType: "ROOM", DM: dm, Mentioned: mentioned, UserEmail: "owner@example.com",
		UserDisplayName: "Owner", Text: "hello", Argument: "hello", MessageName: "spaces/test/messages/m1.thread-1",
	}
}

// roomRootEvent is a new top-level message in a shared room: Chat gives it a thread equal to the space
// and a messageId.messageId name, which is what isTopLevel has to recognise.
func roomRootEvent() *chatmsg.Event {
	return &chatmsg.Event{
		Kind: chatmsg.KindMessage, Space: "spaces/room", Thread: "spaces/room",
		SpaceType: "ROOM", UserEmail: "owner@example.com", UserDisplayName: "Owner",
		Text: "what's the weather tomorrow", Argument: "what's the weather tomorrow",
		MessageName: "spaces/room/messages/root.root",
	}
}

func TestReplyGate_DMThreadAndInlineRouting(t *testing.T) {
	for _, test := range []struct {
		name, answer, wantThread string
		topLevel                 bool
	}{
		// gateEvent's m1.thread-1 is a reply inside a real DM thread: it keeps that thread, for
		// either classifier answer - the THREAD token no longer yanks an in-thread conversation
		// back to the root (Ed's test, 2026-12-14: "in a thread" in the message tripped the
		// keyword and the answer landed at the root).
		{name: "thread in a real thread", answer: "THREAD", wantThread: "spaces/test/threads/thread-1"},
		{name: "inline in a real thread", answer: "INLINE", wantThread: "spaces/test/threads/thread-1"},
		// Ed, 2026-12-14: a top-level DM message - Chat's synthetic per-message thread aside, where
		// the message id is its own thread id - is answered at the DM root, not buried in a thread.
		{name: "inline at the dm root", answer: "INLINE", wantThread: "", topLevel: true},
		{name: "thread at the dm root", answer: "THREAD", wantThread: "", topLevel: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			gate := &fakeGate{answers: map[string]string{chatgate.FlowThreadRequest: test.answer}, errs: map[string]error{}}
			b := New(&fakeChat{}, &fakeGateway{}, Config{ReplyGateMode: "enforce", ReplyGate: gate}, nil)
			ev := gateEvent(true, false)
			if test.topLevel {
				ev.MessageName = "spaces/test/messages/m1.m1"
				ev.Thread = "spaces/test/threads/m1"
			}
			got, suppress := b.replyGate(context.Background(), ev, "hello")
			if suppress || got != test.wantThread {
				t.Fatalf("route=%q suppress=%v, want route=%q", got, suppress, test.wantThread)
			}
			if len(gate.callsFor(chatgate.FlowThreadRequest)) != 1 {
				t.Fatalf("calls=%v", gate.calls)
			}
		})
	}
}

func TestReplyGate_MentionBypassesAndDryRunDoesNotChangeRouting(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{chatgate.FlowThreadRequest: "THREAD"}, errs: map[string]error{}}
	b := New(&fakeChat{}, &fakeGateway{}, Config{ReplyGateMode: "enforce", ReplyGate: gate}, nil)
	got, suppress := b.replyGate(context.Background(), gateEvent(true, true), "hello")
	if suppress || got != "spaces/test/threads/thread-1" || len(gate.calls) != 0 {
		t.Fatalf("mention should bypass gate: route=%q suppress=%v calls=%d", got, suppress, len(gate.calls))
	}

	dryGate := &fakeGate{answers: map[string]string{chatgate.FlowThreadRequest: "THREAD"}, errs: map[string]error{}}
	dry := New(&fakeChat{}, &fakeGateway{}, Config{ReplyGateMode: "dry-run", ReplyGate: dryGate}, nil)
	got, suppress = dry.replyGate(context.Background(), gateEvent(true, false), "hello")
	if suppress || got != "spaces/test/threads/thread-1" {
		t.Fatalf("dry-run changed today's route: route=%q suppress=%v", got, suppress)
	}
}

func TestReplyGate_ThreadSuppressionStillUpdatesSummary(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{
		chatgate.FlowSummary:       "weather tomorrow remains the open question",
		chatgate.FlowShouldRespond: "NO",
	}, errs: map[string]error{}}
	cfg := Config{ReplyGateMode: "enforce", ReplyGate: gate, RequireMentionInRooms: false}
	b := New(&fakeChat{}, &fakeGateway{}, cfg, nil)
	got, suppress := b.replyGate(context.Background(), gateEvent(false, false), "mum says she'll bring the esky")
	if !suppress || got == "" {
		t.Fatalf("expected silent suppression in thread, route=%q suppress=%v", got, suppress)
	}
	if gotSummary := b.summaryFor("spaces/test/threads/thread-1"); gotSummary != "weather tomorrow remains the open question" {
		t.Fatalf("summary=%q", gotSummary)
	}
	if calls := gate.callsFor(chatgate.FlowShouldRespond); len(calls) != 1 || calls[0].summary == "" {
		t.Fatalf("should-respond did not receive running summary: %+v", calls)
	}
}

func TestReplyGate_InvalidClassifierTokenFallsBack(t *testing.T) {
	for _, test := range []struct {
		dm           bool
		wantSuppress bool
	}{
		{dm: true},
		// An answer that is not an exact token means the model went off-prompt, which is the same
		// uncertainty as a transport failure: in a shared thread it silences rather than guesses.
		{dm: false, wantSuppress: true},
	} {
		gate := &fakeGate{answers: map[string]string{
			chatgate.FlowThreadRequest: "THREAD because...",
			chatgate.FlowShouldRespond: "NO because...",
		}, errs: map[string]error{}}
		b := New(&fakeChat{}, &fakeGateway{}, Config{ReplyGateMode: "enforce", ReplyGate: gate, RequireMentionInRooms: false}, nil)
		got, suppress := b.replyGate(context.Background(), gateEvent(test.dm, false), "hello")
		wantThread := "spaces/test/threads/thread-1"
		if suppress != test.wantSuppress || got != wantThread {
			t.Fatalf("dm=%v route=%q suppress=%v, want route=%q suppress=%v", test.dm, got, suppress, wantThread, test.wantSuppress)
		}
	}
}

func TestReplyGate_Fallbacks(t *testing.T) {
	for _, test := range []struct {
		name         string
		dm           bool
		topLevel     bool
		wantSuppress bool
		wantThread   string
		wantAction   string
	}{
		// A 1:1 message is addressed by construction, so a failed classifier still gets the default
		// route. In a shared thread an undecided message is silenced: tagging is the escape hatch.
		{name: "dm classifier failure", dm: true, wantThread: "spaces/test/threads/thread-1", wantAction: "fallback-inline"},
		{name: "dm classifier failure at the root", dm: true, topLevel: true, wantThread: "", wantAction: "fallback-inline"},
		{name: "thread classifier failure", dm: false, wantSuppress: true, wantThread: "spaces/test/threads/thread-1", wantAction: "fallback-suppress"},
	} {
		t.Run(test.name, func(t *testing.T) {
			gate := &fakeGate{answers: map[string]string{}, errs: map[string]error{
				chatgate.FlowThreadRequest: fmt.Errorf("timeout"),
				chatgate.FlowShouldRespond: fmt.Errorf("HTTP 503"),
			}}
			var logs bytes.Buffer
			logger := slog.New(slog.NewTextHandler(&logs, nil))
			b := New(&fakeChat{}, &fakeGateway{}, Config{ReplyGateMode: "enforce", ReplyGate: gate, RequireMentionInRooms: false}, logger)
			ev := gateEvent(test.dm, false)
			if test.topLevel {
				ev.MessageName = "spaces/test/messages/m1.m1"
				ev.Thread = "spaces/test/threads/m1"
			}
			got, suppress := b.replyGate(context.Background(), ev, "hello")
			if suppress != test.wantSuppress || got != test.wantThread {
				t.Fatalf("route=%q suppress=%v, want route=%q suppress=%v", got, suppress, test.wantThread, test.wantSuppress)
			}
			if !strings.Contains(logs.String(), "action="+test.wantAction) {
				t.Fatalf("logs=%q, want action=%s", logs.String(), test.wantAction)
			}
		})
	}
}

func TestGroupTopLevelGateIsHardAndTaggedThreadsRemainEligible(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{
		chatgate.FlowSummary:       "a thread topic",
		chatgate.FlowShouldRespond: "YES",
	}, errs: map[string]error{}}
	b := New(&fakeChat{}, &fakeGateway{}, Config{ReplyGateMode: "dry-run", ReplyGate: gate, RequireMentionInRooms: false}, nil)
	outside := gateEvent(false, false)
	outside.MessageName = "spaces/test/messages/top.top"
	outside.Thread = "spaces/test/threads/top"
	if b.groupMessageEligible(context.Background(), outside) {
		t.Fatal("new group thread was pre-authorized")
	}
	// The hard top-level rule is checked before replyGate, so this path must not call the model.
	if b.groupMessageEligible(context.Background(), outside) || len(gate.calls) != 0 {
		t.Fatalf("untagged top-level message was not ignored: calls=%v", gate.calls)
	}

	tagged := gateEvent(false, true)
	b.markPiThread(tagged.Thread)
	followUp := gateEvent(false, false)
	followUp.MessageName = "spaces/test/messages/follow.thread-1"
	if !b.groupMessageEligible(context.Background(), followUp) {
		t.Fatal("tagged thread was not recorded")
	}
	if _, suppress := b.replyGate(context.Background(), followUp, followUp.Prompt()); suppress {
		t.Fatal("eligible untagged thread was suppressed in dry-run")
	}
	if len(gate.callsFor(chatgate.FlowShouldRespond)) != 1 {
		t.Fatalf("eligible thread did not reach should-respond: %+v", gate.calls)
	}
}

func TestRoomRootUntaggedStaysIgnoredWithoutTheFeatureFlag(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{chatgate.FlowRoomRespond: "YES"}, errs: map[string]error{}}
	for _, test := range []struct {
		mode    string
		mention bool // RequireMentionInRooms: the shipped combination is true.
	}{
		{mode: "off", mention: true},
		{mode: "dry-run"},
		{mode: "enforce"},
	} {
		b := New(&fakeChat{}, &fakeGateway{}, Config{ReplyGateMode: test.mode, ReplyGate: gate, RequireMentionInRooms: test.mention}, nil)
		if b.groupMessageEligible(context.Background(), roomRootEvent()) {
			t.Fatalf("mode %s: room gating pre-authorized without the flag", test.mode)
		}
	}
	if len(gate.calls) != 0 {
		t.Fatalf("default behaviour made model calls: %+v", gate.calls)
	}
}

func TestConfigHonoursOperatorValuesThatHaveNoSentinel(t *testing.T) {
	// DeliverAs and GateRoomRootUntagged are read from the operator's config, not from the pristine
	// defaults: a pod that sets PI_CHAT_DELIVER_AS=steer must actually steer.
	steer := New(&fakeChat{}, &fakeGateway{}, Config{DeliverAs: "steer"}, nil)
	if steer.cfg.DeliverAs != "steer" {
		t.Fatalf("DeliverAs=%q", steer.cfg.DeliverAs)
	}
	if got := New(&fakeChat{}, &fakeGateway{}, Config{DeliverAs: "fold"}, nil).cfg.DeliverAs; got != "steer" {
		t.Fatalf("DeliverAs alias=%q", got)
	}
	if got := New(&fakeChat{}, &fakeGateway{}, Config{DeliverAs: "nonsense"}, nil).cfg.DeliverAs; got != "followUp" {
		t.Fatalf("unknown DeliverAs=%q, want the default", got)
	}
	if got := New(&fakeChat{}, &fakeGateway{}, Config{GateRoomRootUntagged: true}, nil).cfg.GateRoomRootUntagged; !got {
		t.Fatal("GateRoomRootUntagged was dropped by withDefaults")
	}
}

// Ed's rule, 2026-12-14: an untagged room-root message is answered at the room root. Chat gives every
// new room message a synthetic thread of its own; that thread is where a mention lands, not where an
// unasked-for answer hides. Suppressed verdicts keep whatever thread came with the event - the route
// is irrelevant when nothing is posted.
func TestRoomRootGateAnswersAtTheRoomRootAndStaysSilentOnNo(t *testing.T) {
	for _, test := range []struct {
		name         string
		thread       string
		answer       string
		wantThread   string
		wantSuppress bool
	}{
		{name: "yes at the room root", thread: "spaces/room/threads/root-thread", answer: "YES", wantThread: ""},
		{name: "yes with no thread resource", thread: "spaces/room", answer: "YES", wantThread: ""},
		{name: "no", thread: "spaces/room/threads/root-thread", answer: "NO", wantThread: "spaces/room/threads/root-thread", wantSuppress: true},
		{name: "off prompt", thread: "spaces/room/threads/root-thread", answer: "YES probably", wantThread: "spaces/room/threads/root-thread", wantSuppress: true},
		{name: "classifier failure", thread: "spaces/room/threads/root-thread", answer: "", wantThread: "spaces/room/threads/root-thread", wantSuppress: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			gate := &fakeGate{answers: map[string]string{chatgate.FlowRoomRespond: test.answer}, errs: map[string]error{}}
			if test.answer == "" {
				gate.errs[chatgate.FlowRoomRespond] = fmt.Errorf("HTTP 503")
			}
			b := New(&fakeChat{}, &fakeGateway{}, Config{
				ReplyGateMode: "enforce", ReplyGate: gate, RequireMentionInRooms: false,
				GateRoomRootUntagged: true,
			}, nil)
			ev := roomRootEvent()
			ev.Thread = test.thread
			if !b.groupMessageEligible(context.Background(), ev) {
				t.Fatal("room root was not eligible with the flag on")
			}
			got, suppress := b.replyGate(context.Background(), ev, ev.Prompt())
			if suppress != test.wantSuppress || got != test.wantThread {
				t.Fatalf("route=%q suppress=%v, want route=%q suppress=%v", got, suppress, test.wantThread, test.wantSuppress)
			}
			if len(gate.callsFor(chatgate.FlowSummary)) != 0 {
				t.Fatalf("a room root message has no thread to summarise: %+v", gate.calls)
			}
			calls := gate.callsFor(chatgate.FlowRoomRespond)
			if len(calls) != 1 {
				t.Fatalf("room gate calls=%+v", gate.calls)
			}
		})
	}
}

// The routing rule in one place, per level a message can arrive at: a mention is answered in a thread;
// an untagged message is answered at the level it arrived - the room root stays root, and a real thread
// keeps that thread even when pi-chat has never spoken in it. The intrusion subtest is why the forward
// branch keys on isTopLevel and not on the flow: room-respond answers both new roots and intrusions,
// and only the first may move to the root.
func TestReplyGate_RoutingMirrorsArrivalLevel(t *testing.T) {
	t.Run("mention at the root answers in Chat's thread for it", func(t *testing.T) {
		gate := &fakeGate{answers: map[string]string{chatgate.FlowRoomRespond: "YES"}, errs: map[string]error{}}
		b := New(&fakeChat{}, &fakeGateway{}, Config{ReplyGateMode: "enforce", GateRoomRootMode: "enforce", ReplyGate: gate, RequireMentionInRooms: false}, nil)
		ev := roomRootEvent()
		// Production shape: finish() derives a synthetic per-message thread from the <id>.<id> name.
		ev.Thread = "spaces/room/threads/root-msg"
		ev.MessageName = "spaces/room/messages/root-msg.root-msg"
		ev.Mentioned = true
		got, suppress := b.replyGate(context.Background(), ev, ev.Prompt())
		if suppress || got != "spaces/room/threads/root-msg" {
			t.Fatalf("mention route=%q suppress=%v, want Chat's thread for the message", got, suppress)
		}
		if len(gate.calls) != 0 {
			t.Fatalf("a mention must not spend a gate call: %+v", gate.calls)
		}
	})
	t.Run("untagged inside a pi-chat thread stays in it", func(t *testing.T) {
		conv := &fakeConversation{people: []Person{botPerson(), humanPerson("users/222", "owner@example.com")}, transcript: "[03:25] Owner: are you working today?"}
		gate := &fakeGate{answers: map[string]string{chatgate.FlowShouldRespond: "YES"}, errs: map[string]error{}}
		b := New(&fakeChat{ownedThreads: map[string]bool{}}, &fakeGateway{}, Config{
			ReplyGateMode: "enforce", GateRoomRootMode: "enforce", ReplyGate: gate, Conversation: conv,
			Allowlist: []string{"owner@example.com"}, RequireMentionInRooms: false,
		}, nil)
		ev := gateEvent(false, false) // m1.thread-1: a thread pi-chat has already spoken in
		if !b.groupMessageEligible(context.Background(), ev) {
			t.Fatal("a continuation was not eligible")
		}
		got, suppress := b.replyGate(context.Background(), ev, ev.Prompt())
		if suppress || got != "spaces/test/threads/thread-1" {
			t.Fatalf("route=%q suppress=%v, want the thread the message arrived in", got, suppress)
		}
	})
	t.Run("untagged inside a stranger's thread stays in it", func(t *testing.T) {
		conv := &fakeConversation{people: []Person{humanPerson("users/222", "owner@example.com")}, transcript: "[00:54] A: yeah\n[00:56] B: same here"}
		gate := &fakeGate{answers: map[string]string{chatgate.FlowRoomRespond: "YES"}, errs: map[string]error{}}
		b := New(&fakeChat{}, &fakeGateway{}, Config{
			ReplyGateMode: "enforce", GateRoomRootMode: "enforce", ReplyGate: gate, Conversation: conv,
			Allowlist: []string{"owner@example.com"}, RequireMentionInRooms: false,
		}, nil)
		ev := gateEvent(false, false)
		if !b.groupMessageEligible(context.Background(), ev) {
			t.Fatal("an intrusion decision was not eligible")
		}
		got, suppress := b.replyGate(context.Background(), ev, ev.Prompt())
		if suppress || got != "spaces/test/threads/thread-1" {
			t.Fatalf("route=%q suppress=%v: the room flow must not drag an in-thread answer to the root", got, suppress)
		}
	})
}

func TestRoomRootGateSeesWhatPiChatLastSaidInTheRoom(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{chatgate.FlowRoomRespond: "YES"}, errs: map[string]error{}}
	b := New(&fakeChat{}, &fakeGateway{}, Config{
		ReplyGateMode: "enforce", ReplyGate: gate, RequireMentionInRooms: false,
		GateRoomRootUntagged: true,
	}, nil)
	b.noteRoomAnswer("spaces/room", "overnight low was 4C and the shed heater ran three times")
	ev := roomRootEvent()
	ev.Text = "that seems cold, what was it overnight"
	if _, suppress := b.replyGate(context.Background(), ev, ev.Prompt()); suppress {
		t.Fatal("room gate suppressed a follow-up on its own report")
	}
	calls := gate.callsFor(chatgate.FlowRoomRespond)
	if len(calls) != 1 || !strings.Contains(calls[0].summary, "overnight low was 4C") {
		t.Fatalf("room gate ran without the bot's own last answer: %+v", calls)
	}
	if other := b.roomAnswerFor("spaces/other"); other != "" {
		t.Fatalf("room context leaked across spaces: %q", other)
	}
}

func TestRoomRootGateDryRunMeasuresWithoutPosting(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{chatgate.FlowRoomRespond: "YES"}, errs: map[string]error{}}
	// The room trial mode is deliberately independent of the global gate mode: the deployed bridge runs
	// enforce for mentions, DMs and tagged threads, and watching a room must not downgrade those.
	b := New(&fakeChat{}, &fakeGateway{}, Config{
		ReplyGateMode: "enforce", ReplyGate: gate, RequireMentionInRooms: false,
		GateRoomRootMode: "dry-run",
	}, nil)
	ev := roomRootEvent()
	if !b.groupMessageEligible(context.Background(), ev) {
		t.Fatal("dry-run must still measure the room classifier")
	}
	if _, suppress := b.replyGate(context.Background(), ev, ev.Prompt()); !suppress {
		t.Fatal("dry-run would have answered a room message")
	}
	if len(gate.callsFor(chatgate.FlowRoomRespond)) != 1 {
		t.Fatalf("dry-run did not measure: %+v", gate.calls)
	}
}

// The whole bridge used to have one gate mode, so trialling a room meant setting dry-run globally, and
// dry-run never suppresses: group-thread messages the gate had been silencing would have been answered
// for the duration of the trial. This is the regression test for that trap.
func TestRoomDryRunDoesNotDowngradeFlowsThatAlreadyGate(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{
		chatgate.FlowRoomRespond:   "YES",
		chatgate.FlowSummary:       "garage door still open",
		chatgate.FlowShouldRespond: "NO",
	}, errs: map[string]error{}}
	b := New(&fakeChat{}, &fakeGateway{}, Config{
		ReplyGateMode: "enforce", GateRoomRootMode: "dry-run", ReplyGate: gate, RequireMentionInRooms: false,
	}, nil)
	if _, suppress := b.replyGate(context.Background(), roomRootEvent(), "anyone seen my other phone"); !suppress {
		t.Fatal("room dry-run answered in a shared room")
	}
	if _, suppress := b.replyGate(context.Background(), gateEvent(false, false), "mum says she'll bring the esky"); !suppress {
		t.Fatal("room dry-run turned should-respond suppression into an answer")
	}
	if len(gate.callsFor(chatgate.FlowShouldRespond)) != 1 {
		t.Fatalf("should-respond did not run while the room was being watched: %+v", gate.calls)
	}
}

func TestRoomGateModeAliasesAndUnknownValues(t *testing.T) {
	if got := New(&fakeChat{}, &fakeGateway{}, Config{GateRoomRootMode: "classify"}, nil).cfg.GateRoomRootMode; got != "enforce" {
		t.Fatalf("classify alias=%q, want enforce", got)
	}
	if got := New(&fakeChat{}, &fakeGateway{}, Config{GateRoomRootUntagged: true}, nil).cfg.GateRoomRootMode; got != "enforce" {
		t.Fatalf("legacy bool did not map to a mode: %q", got)
	}
	// A typo in a pod env var must not put untested text in front of other people.
	if got := New(&fakeChat{}, &fakeGateway{}, Config{GateRoomRootMode: "sometimes"}, nil).cfg.GateRoomRootMode; got != "ignore" {
		t.Fatalf("unknown room mode %q did not fall back to ignoring", got)
	}
	if got := New(&fakeChat{}, &fakeGateway{}, Config{}, nil).cfg.GateRoomRootMode; got != "ignore" {
		t.Fatalf("default room mode=%q, want ignore", got)
	}
}

func TestGroupThreadOwnershipSurvivesBridgeRestart(t *testing.T) {
	thread := "spaces/test/threads/persisted"
	chat := &fakeChat{ownedThreads: map[string]bool{thread: true}}
	first := New(chat, &fakeGateway{}, Config{ReplyGateMode: "dry-run", ReplyGate: &fakeGate{answers: map[string]string{}, errs: map[string]error{}}, RequireMentionInRooms: false}, nil)
	ev := gateEvent(false, false)
	ev.Thread = thread
	ev.MessageName = "spaces/test/messages/follow-up.persisted"
	if !first.groupMessageEligible(context.Background(), ev) {
		t.Fatal("first bridge did not recover ownership from Chat history")
	}
	second := New(chat, &fakeGateway{}, Config{ReplyGateMode: "dry-run", ReplyGate: &fakeGate{answers: map[string]string{}, errs: map[string]error{}}, RequireMentionInRooms: false}, nil)
	if !second.groupMessageEligible(context.Background(), ev) {
		t.Fatal("restarted bridge did not recover ownership from Chat history")
	}
}

// TestWithDefaultsCarriesEveryConfigField is a guard against a bug class this package has now produced
// twice: withDefaults starts from DefaultConfig() and rebuilds the config field by field, so adding a
// field to Config without copying it here means every bridge that sets that field gets a zero value and
// the feature quietly does nothing. Identity was dropped exactly that way - the room identity lookup was
// configured, wired and unit-tested in isolation, and nil by the time the bridge used it.
//
// The test is deliberately annoying rather than clever: it fails if a new Config field is not exercised
// with a non-zero value, because a fixture that leaves a field empty cannot notice it being dropped.
func TestWithDefaultsCarriesEveryConfigField(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{}, errs: map[string]error{}}
	identity := &fakeIdentity{byID: map[string]SenderIdentity{}}
	in := Config{
		Allowlist:             []string{"someone@example.com"},
		RequireMentionInRooms: true,
		GateRoomRootUntagged:  true,
		GateRoomRootMode:      "enforce",
		RelayMode:             "off",
		SilentSpaces:          []string{"spaces/MUTED"},
		Silent:                map[string]bool{"spaces/MUTED": true},
		StatusMode:            "patch",
		DeliverAs:             "followUp",
		BurstWindow:           45 * time.Second,
		Eyes:                  "👀",
		Thinking:              "🤔",
		PollInterval:          10 * time.Millisecond,
		MaxWait:               2 * time.Second,
		DrainWait:             5 * time.Second,
		JournalFile:           filepath.Join(t.TempDir(), "turns.json"),
		MaxChars:              4000,
		ImageMaxBytes:         1 << 20,
		MaxImages:             2,
		PrefixWithSender:      true,
		ReplyGateMode:         "enforce",
		ReplyGate:             gate,
		ReplyGateEndpoint:     "http://127.0.0.1:1/v1/chat/completions",
		ReplyGateModel:        "some/model",
		Identity:              identity,
		IdentitySeed:          map[string]string{"users/1": "someone@example.com"},
		ReplyGateTimeout:      3 * time.Second,
		ReplyGateAttempts:     []time.Duration{3 * time.Second},
		GateKeepAlive:         30 * time.Millisecond,
		Conversation:          &fakeConversation{transcript: "[00:01] Owner: hello"},
		GateContextMessages:   7,
		GateContextChars:      800,
		OutboundSpaces:        []string{"spaces/GRANTED"},
		OutboundPerHour:       3,
		OutboundMaxChars:      3000,
		OutboundInterval:      40 * time.Millisecond,
	}

	out := in.withDefaults()

	inValue := reflect.ValueOf(in)
	outValue := reflect.ValueOf(out)
	if inValue.NumField() != outValue.NumField() {
		t.Fatalf("Config has %d fields and withDefaults returned %d", inValue.NumField(), outValue.NumField())
	}
	fields := reflect.TypeOf(in)
	for i := 0; i < inValue.NumField(); i++ {
		name := fields.Field(i).Name
		if isZeroValue(inValue.Field(i)) {
			t.Errorf("Config.%s is not exercised by this fixture: a copy dropped in withDefaults would go unnoticed. Set it to a non-zero value.", name)
			continue
		}
		if isZeroValue(outValue.Field(i)) {
			t.Errorf("Config.%s was set and came back empty: withDefaults dropped it", name)
		}
	}
}

// A quiet room is not a free room. The inference endpoint drops the model while nobody is talking, and
// the next real message pays for the reload inside the answering path (measured on the shipped endpoint:
// 17982ms after ~70 minutes idle, 203-394ms after ~11). The bridge keeps it warm in the background.
func TestBridgeKeepsTheGateWarmAfterBoot(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{}, errs: map[string]error{}}
	cfg := fastConfig()
	cfg.ReplyGate = gate
	cfg.ReplyGateMode = "enforce"
	cfg.GateKeepAlive = 20 * time.Millisecond
	New(&fakeChat{downloads: map[string][]byte{}}, &fakeGateway{turns: map[string]gateway.Turn{}}, cfg, nil)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		warms, keeps := gate.warmCounts()
		if warms >= 1 && keeps >= 2 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	warms, keeps := gate.warmCounts()
	t.Fatalf("warms=%d keepWarms=%d, want the boot warm-up plus at least two keep-warms", warms, keeps)
}

// PI_CHAT_GATE_KEEPALIVE_MINUTES=off has to mean off, not "the default anyway": a deployment that says
// no background calls should not be making them.
func TestBridgeGateKeepAliveOffMeansOff(t *testing.T) {
	gate := &fakeGate{answers: map[string]string{}, errs: map[string]error{}}
	cfg := fastConfig()
	cfg.ReplyGate = gate
	cfg.ReplyGateMode = "enforce"
	cfg.GateKeepAlive = -1
	New(&fakeChat{downloads: map[string][]byte{}}, &fakeGateway{turns: map[string]gateway.Turn{}}, cfg, nil)

	time.Sleep(150 * time.Millisecond)
	warms, keeps := gate.warmCounts()
	if warms < 1 {
		t.Fatalf("warm-up at boot did not run: warms=%d", warms)
	}
	if keeps != 0 {
		t.Fatalf("keep-alive said off but made %d background calls", keeps)
	}
}

// A ten minute Chat answer is usually not the model's fault: the prompt queued behind the run already
// going. The two waits have to be separate numbers in the log, or nobody can act on either one.
func TestWatch_LogsQueueWaitSeparatelyFromAgentWork(t *testing.T) {
	var logs bytes.Buffer
	chat := &fakeChat{downloads: map[string][]byte{}}
	gw := &fakeGateway{turns: map[string]gateway.Turn{}, state: gateway.State{Idle: true, Model: "rooter/test-model"}}
	cfg := fastConfig()
	cfg.PollInterval = 20 * time.Millisecond
	b := New(chat, gw, cfg, slog.New(slog.NewTextHandler(&logs, nil)))

	raw := withText(t, fixtureBytes(t, "dm_message.json"), "how long does this take")
	if err := b.Handle(context.Background(), "id-queue", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	id := gw.lastPrompt().ID

	// The gateway holds a follow-up as "queued" until the session is idle, then runs it, then settles it.
	gw.setTurn(id, gateway.Turn{ID: id, Status: "queued"})
	time.Sleep(90 * time.Millisecond)
	gw.setTurn(id, gateway.Turn{ID: id, Status: "running", Turns: 1})
	time.Sleep(90 * time.Millisecond)
	gw.setTurn(id, gateway.Turn{ID: id, Status: "settled", Text: "not long"})
	b.Wait()

	out := logs.String()
	if !strings.Contains(out, "agent started the turn") {
		t.Fatalf("the moment the session picked it up was never logged: %q", out)
	}
	line := logLineWith(out, "replied")
	if line == "" {
		t.Fatalf("no replied line in %q", out)
	}
	for _, field := range []string{"queued=", "worked=", "after="} {
		if !strings.Contains(line, field) {
			t.Fatalf("reply line %q is missing %s", line, field)
		}
	}
	// Both halves of the wait have to be real numbers, not placeholders.
	if strings.Contains(line, "queued=0.0s") || strings.Contains(line, "worked=0.0s") {
		t.Fatalf("reply line %q did not measure both the queue and the run", line)
	}
	if !strings.Contains(strings.Join(chat.allPosts(), "\n"), "not long") {
		t.Fatalf("answer was not posted: %v", chat.allPosts())
	}
}

// Time spent queued is other work finishing, not this turn running out of time. A message that waited
// longer than MaxWait still has to get its answer, and must not be reported as a turn that timed out.
func TestWatch_QueuedTurnGetsItsOwnWaitingBudget(t *testing.T) {
	var logs bytes.Buffer
	chat := &fakeChat{downloads: map[string][]byte{}}
	gw := &fakeGateway{turns: map[string]gateway.Turn{}, state: gateway.State{Idle: true, Model: "rooter/test-model"}}
	cfg := fastConfig()
	cfg.PollInterval = 10 * time.Millisecond
	cfg.MaxWait = 150 * time.Millisecond
	b := New(chat, gw, cfg, slog.New(slog.NewTextHandler(&logs, nil)))

	raw := withText(t, fixtureBytes(t, "dm_message.json"), "answer me late but answer me")
	if err := b.Handle(context.Background(), "id-late", raw); err != nil {
		t.Fatalf("handle: %v", err)
	}
	id := gw.lastPrompt().ID

	gw.setTurn(id, gateway.Turn{ID: id, Status: "queued"})
	time.Sleep(250 * time.Millisecond) // longer than MaxWait, still inside the patience ceiling
	gw.setTurn(id, gateway.Turn{ID: id, Status: "running", Turns: 1})
	time.Sleep(100 * time.Millisecond)
	gw.setTurn(id, gateway.Turn{ID: id, Status: "settled", Text: "here is the answer"})
	b.Wait()

	out := logs.String()
	for _, wrong := range []string{"outlived the watching deadline", "stopped watching", "queued turn never started"} {
		if strings.Contains(out, wrong) {
			t.Fatalf("a queued turn was reported as %q: %q", wrong, out)
		}
	}
	// While it waited, the bubble said what was actually happening rather than claiming work.
	if !strings.Contains(out, "turn still queued") {
		t.Fatalf("the queue wait was never reported to the user: %q", out)
	}
	if _, patched := chat.patchOf(chat.nameOf(b.cfg.Eyes)); !patched {
		t.Fatalf("no queued notice was put on the bubble: posts=%v", chat.allPosts())
	}
	if !strings.Contains(strings.Join(chat.allPosts(), "\n"), "here is the answer") {
		t.Fatalf("late answer was dropped: posts=%v logs=%q", chat.allPosts(), out)
	}
}

func logLineWith(haystack, msg string) string {
	for _, line := range strings.Split(haystack, "\n") {
		if strings.Contains(line, "msg="+msg) {
			return line
		}
	}
	return ""
}

func isZeroValue(v reflect.Value) bool {
	if !v.IsValid() {
		return true
	}
	switch v.Kind() {
	case reflect.Slice, reflect.Map:
		return v.Len() == 0
	default:
		return v.IsZero()
	}
}

// fakeConversation is the window the bridge reads: the transcript, the people in it, and the failure
// that used to be the interesting case. It records what it was asked for because "one Chat read per
// message" is a property the pipeline depends on and cannot be seen in any other output.
type fakeConversation struct {
	mu         sync.Mutex
	asks       []string
	people     []Person
	transcript string
	err        error
}

func (c *fakeConversation) Context(_ context.Context, space, thread string) (RoomContext, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.asks = append(c.asks, space+"|"+thread)
	if c.err != nil {
		return RoomContext{}, c.err
	}
	return RoomContext{Transcript: c.transcript, People: c.people}, nil
}

func (c *fakeConversation) askList() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.asks...)
}

func botPerson() Person {
	return Person{ID: "users/111", DisplayName: "pi-chat", Bot: true}
}

func humanPerson(id, email string) Person {
	return Person{ID: id, Email: email, DisplayName: "Owner"}
}

// The ownership question used to be answered by an app-credential read that answers
// 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT in production; groupMessageEligible then returned false and the
// message disappeared without a model call. The window answers it instead, and a thread pi-chat has
// spoken in stays a continuation.
func TestConversation_OwnershipComesFromTheWindow(t *testing.T) {
	conv := &fakeConversation{
		people:     []Person{botPerson(), humanPerson("users/222", "owner@example.com")},
		transcript: "[03:25] Owner: so what's the scoop mr. bot, are you working today or not?",
	}
	gate := &fakeGate{answers: map[string]string{chatgate.FlowShouldRespond: "YES"}, errs: map[string]error{}}
	// ownedThreads is empty on purpose: the app fake says "not ours", so any pass here came from the window.
	b := New(&fakeChat{ownedThreads: map[string]bool{}}, &fakeGateway{}, Config{
		ReplyGateMode: "enforce", GateRoomRootMode: "enforce", ReplyGate: gate, Conversation: conv,
		Allowlist: []string{"owner@example.com"}, RequireMentionInRooms: false,
	}, nil)

	ev := gateEvent(false, false)
	if !b.groupMessageEligible(context.Background(), ev) {
		t.Fatal("a thread the window shows pi-chat posted in was not eligible")
	}
	if _, suppress := b.replyGate(context.Background(), ev, ev.Prompt()); suppress {
		t.Fatal("a continuation the classifier said YES to was suppressed")
	}
	calls := gate.callsFor(chatgate.FlowShouldRespond)
	if len(calls) != 1 {
		t.Fatalf("a thread pi-chat speaks in should be judged as a continuation, calls=%v", gate.calls)
	}
	if calls[0].transcript == "" {
		t.Fatal("the classifier decided on a bare line with no conversation")
	}
	// One read per message, shared by eligibility and the gate: the Chat API is slower than the model.
	if asks := conv.askList(); len(asks) != 1 {
		t.Fatalf("the window was read %d times for one message: %v", len(asks), asks)
	}
}

// A thread pi-chat has never spoken in is an intrusion decision, and the room prompt is the one that
// weighs "would answering be barging in". It must be judged, not silently ignored - which is what the
// old code did before the message ever reached a model.
func TestConversation_ForeignThreadIsJudgedForIntrusion(t *testing.T) {
	conv := &fakeConversation{people: []Person{humanPerson("users/222", "owner@example.com")}, transcript: "[00:54] A: yeah\n[00:56] B: same here"}
	gate := &fakeGate{answers: map[string]string{chatgate.FlowRoomRespond: "NO"}, errs: map[string]error{}}
	b := New(&fakeChat{}, &fakeGateway{}, Config{
		ReplyGateMode: "enforce", GateRoomRootMode: "enforce", ReplyGate: gate, Conversation: conv,
		Allowlist: []string{"owner@example.com"}, RequireMentionInRooms: false,
	}, nil)
	ev := gateEvent(false, false)
	if !b.groupMessageEligible(context.Background(), ev) {
		t.Fatal("an untagged message in a stranger's thread was dropped before the classifier")
	}
	if _, suppress := b.replyGate(context.Background(), ev, ev.Prompt()); !suppress {
		t.Fatal("the room classifier said NO and the bridge answered anyway")
	}
	if len(gate.callsFor(chatgate.FlowRoomRespond)) != 1 || len(gate.callsFor(chatgate.FlowShouldRespond)) != 0 {
		t.Fatalf("wrong prompt used for a thread pi-chat is not part of: %v", gate.calls)
	}
}

// The failure mode being retired is a lookup error that silently deletes a message. A window Google will
// not open must degrade to today's behaviour - judge the line, log that context is missing - never to a
// drop.
func TestConversation_UnreadableWindowStillReachesTheClassifier(t *testing.T) {
	conv := &fakeConversation{err: fmt.Errorf("chatevents: history: http 403: ACCESS_TOKEN_SCOPE_INSUFFICIENT")}
	gate := &fakeGate{answers: map[string]string{chatgate.FlowShouldRespond: "YES"}, errs: map[string]error{}}
	b := New(&fakeChat{ownedThreads: map[string]bool{}}, &fakeGateway{}, Config{
		ReplyGateMode: "enforce", GateRoomRootMode: "enforce", ReplyGate: gate, Conversation: conv,
		Allowlist: []string{"owner@example.com"}, RequireMentionInRooms: false,
	}, nil)
	ev := gateEvent(false, false)
	if !b.groupMessageEligible(context.Background(), ev) {
		t.Fatal("a failed context read dropped the message")
	}
	if _, suppress := b.replyGate(context.Background(), ev, ev.Prompt()); suppress {
		t.Fatal("a failed context read suppressed a message the classifier never got to judge")
	}
	if len(gate.callsFor(chatgate.FlowShouldRespond)) != 1 {
		t.Fatalf("a message with no window should keep the continuation prompt it always had: %v", gate.calls)
	}
}

// The room listener ships {"name":"users/<id>","type":"HUMAN"} and no email; messages.list in the same
// space ships that same id with an email. Resolving from the window means a person who has never tagged
// the app can be identified without a second read.
func TestRoomIdentityResolvedFromTheConversationWindow(t *testing.T) {
	conv := &fakeConversation{people: []Person{humanPerson("users/999", "owner@example.com")}}
	b := New(&fakeChat{}, &fakeGateway{}, Config{Conversation: conv, Allowlist: []string{"owner@example.com"}}, nil)
	ev := gateEvent(false, false)
	ev.UserEmail = ""
	ev.UserID = "users/999"

	key, source, ok := b.resolveRoomIdentity(context.Background(), ev)
	if !ok || key != "users/999" || source != identityFromConversation {
		t.Fatalf("identity not resolved from the window: key=%q source=%q ok=%v", key, source, ok)
	}
	if ev.UserEmail != "owner@example.com" {
		t.Fatalf("email not filled in: %q", ev.UserEmail)
	}
	if !b.allowed(ev) {
		t.Fatal("an identity resolved from the window does not satisfy the allowlist")
	}
	// Learning it once must not cost another read the next time the same person speaks: the bridge keeps
	// the binding, and a fresh event from the same id resolves without asking Google again.
	before := len(conv.askList())
	again := gateEvent(false, false)
	again.UserEmail = ""
	again.UserID = "users/999"
	key2, source2, ok2 := b.resolveRoomIdentity(context.Background(), again)
	if !ok2 || key2 != "users/999" || source2 == identityFromConversation {
		t.Fatalf("second sighting did not use the remembered binding: key=%q source=%q ok=%v", key2, source2, ok2)
	}
	if again.UserEmail != "owner@example.com" {
		t.Fatalf("remembered email not applied: %q", again.UserEmail)
	}
	if len(conv.askList()) != before {
		t.Fatalf("the window was re-read for a person already identified: %v", conv.askList())
	}
}

// Ed's requirement, stated plainly: being @'d into the middle of a thread is the case where the thing
// being asked about is not in the message. pi-chat's own reply at 04:04 on 2026-11-26 was to
// "still no non-mentions then i guess huh?", in a thread whose root - a fortnightly pay schedule request
// from 2026-11-23 - Pi had never been shown.
func TestMentionPromptCarriesTheConversationWindow(t *testing.T) {
	chat := &fakeChat{}
	gw := &fakeGateway{turns: map[string]gateway.Turn{}}
	window := "[07:14] Owner: @pi-chat can you give me a fortnightly schedule in terms of when i get paid\n…" +
		"\n[04:04] Owner: @pi-chat still no non-mentions then i guess huh?"
	conv := &fakeConversation{people: []Person{botPerson(), humanPerson("users/222", "owner@example.com")}, transcript: window}
	b := New(chat, gw, Config{
		Conversation: conv, Allowlist: []string{"owner@example.com"},
		ReplyGateMode: "enforce", GateRoomRootMode: "enforce",
		ReplyGate: &fakeGate{answers: map[string]string{}, errs: map[string]error{}},
		MaxWait:   20 * time.Millisecond, PollInterval: time.Millisecond,
	}, nil)

	ev := gateEvent(false, true)
	if err := b.onMessage(context.Background(), ev); err != nil {
		t.Fatalf("onMessage: %v", err)
	}
	b.Wait()
	prompts := gw.promptList()
	if len(prompts) != 1 {
		t.Fatalf("prompts=%d, want the mention to reach Pi exactly once", len(prompts))
	}
	if !strings.Contains(prompts[0].Text, "fortnightly schedule") {
		t.Fatalf("the thread root never reached the run: %q", prompts[0].Text)
	}
	if !strings.Contains(prompts[0].Text, "still no non-mentions") {
		t.Fatalf("the message itself is missing from the prompt: %q", prompts[0].Text)
	}
}

// An empty message is silence, not a sentence about emptiness. Two reasons, and the second is why this
// test exists: a room photo takes exactly this path today, because the workspace field mask names no
// attachment field and so a picture arrives with neither text nor attachments. It used to answer
// "I got an empty message." to a photograph - which told the room we cannot see, and cost a turn.
func TestEmptyMessageIsSilent(t *testing.T) {
	for _, test := range []struct {
		name string
		ev   *chatmsg.Event
	}{
		{"dm", gateEvent(true, false)},
		{"room", roomRootEvent()},
	} {
		b, chat, gw := newTestBridge(t)
		ev := test.ev
		ev.Text, ev.Argument = "", ""
		if err := b.onMessage(context.Background(), ev); err != nil {
			t.Fatalf("%s: onMessage: %v", test.name, err)
		}
		if got := len(chat.allPosts()); got != 0 {
			t.Fatalf("%s: posts = %d, want silence: %#v", test.name, got, chat.allPosts())
		}
		if got := gw.promptCount(); got != 0 {
			t.Fatalf("%s: prompts = %d, want Pi never woken", test.name, got)
		}
	}
}

// Quick-fire messages are one thought arriving in pieces: an accidental send, then the correct one seconds
// later. Queueing the second behind the first answers the typo and then answers the correction, which is two
// replies for one request. Inside the burst window the follow-up steers the run that is already going.
func TestDeliverAsFor(t *testing.T) {
	const space = "spaces/m4d90aAAAAE"
	b, _, _ := newTestBridge(t)

	// No run in flight: nothing to fold into.
	b.cfg.BurstWindow = time.Minute
	if got, fold := b.deliverAsFor(space); got != "followUp" || fold != "" {
		t.Errorf("idle space = %q/%q, want followUp and no fold target", got, fold)
	}
	b.watches[space] = &watch{turnID: "turn-1", space: space, opened: time.Now()}
	if got, fold := b.deliverAsFor(space); got != "steer" || fold != "turn-1" {
		t.Errorf("follow-up 5s into a run = %q/%q, want steer into turn-1", got, fold)
	}
	b.watches[space] = &watch{turnID: "turn-2", space: space, opened: time.Now().Add(-5 * time.Minute)}
	if got, fold := b.deliverAsFor(space); got != "followUp" || fold != "" {
		t.Errorf("message 5 minutes into a run = %q/%q, want it to keep its own turn", got, fold)
	}
	// A watch recovered from the journal has no opened time, and folding into a run we cannot date is a
	// guess about somebody's task.
	b.watches[space] = &watch{turnID: "turn-3", space: space}
	if got, _ := b.deliverAsFor(space); got != "followUp" {
		t.Errorf("recovered watch = %q, want the conservative queue", got)
	}
	// The window is a knob, and off has to mean off.
	b.watches[space] = &watch{turnID: "turn-4", space: space, opened: time.Now()}
	b.cfg.BurstWindow = 0
	if got, _ := b.deliverAsFor(space); got != "followUp" {
		t.Errorf("burst window 0 = %q, want the rule disabled", got)
	}
	// A global steer default is already what the operator asked for; the rule must not rewrite it.
	b.cfg.BurstWindow = time.Minute
	b.cfg.DeliverAs = "steer"
	b.watches[space] = &watch{turnID: "turn-5", space: space, opened: time.Now().Add(-9 * time.Minute)}
	if got, fold := b.deliverAsFor(space); got != "steer" || fold != "" {
		t.Errorf("cfg steer = %q/%q, want steer passed through unchanged", got, fold)
	}
}

func TestHandle_QuickFollowUpSteersTheOpenRun(t *testing.T) {
	b, _, gw := newTestBridge(t)
	b.cfg.BurstWindow = time.Minute
	fixture := fixtureBytes(t, "dm_message.json")

	if err := b.Handle(context.Background(), "psm-1", withText(t, fixture, "let's just go without reacts")); err != nil {
		t.Fatalf("first message: %v", err)
	}
	if err := b.Handle(context.Background(), "psm-2", withMessageName(t, withText(t, fixture, "sorry - no reacts at all"), "spaces/m4d90aAAAAE/messages/second")); err != nil {
		t.Fatalf("follow-up: %v", err)
	}
	if len(gw.prompts) != 2 {
		t.Fatalf("prompts = %d, want both messages sent", len(gw.prompts))
	}
	if gw.prompts[0].DeliverAs != "followUp" {
		t.Errorf("first message = %q, want followUp: there is no run to fold into", gw.prompts[0].DeliverAs)
	}
	if gw.prompts[1].DeliverAs != "steer" {
		t.Errorf("follow-up = %q, want steer into the run that opened moments ago", gw.prompts[1].DeliverAs)
	}

	// The same person, later: now it is a new request and keeps its own turn.
	b.mu.Lock()
	b.watches["spaces/m4d90aAAAAE"] = &watch{turnID: "turn-old", space: "spaces/m4d90aAAAAE", opened: time.Now().Add(-10 * time.Minute)}
	b.mu.Unlock()
	if err := b.Handle(context.Background(), "psm-3", withMessageName(t, withText(t, fixture, "what is on for dinner"), "spaces/m4d90aAAAAE/messages/third")); err != nil {
		t.Fatalf("late message: %v", err)
	}
	if got := gw.prompts[2].DeliverAs; got != "followUp" {
		t.Errorf("message 10 minutes into a run = %q, want followUp", got)
	}
	for _, p := range gw.prompts {
		gw.settle(p.ID, "done")
	}
	b.Wait()
}
