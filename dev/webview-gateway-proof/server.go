// Local-only peer for the Android WebView probe. Run in a fresh scratch directory.
package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/big"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const portal = "portal.probe.test"
const files = "files.peer.test"
const outer = "public.probe.test"
const echExtension = 0xfe0d

// All names are reserved. files.peer.test plays the role of the challenge origin.
var extra = []string{"sub.files.peer.test", "otherfiles.peer.test", "files.peer.test.extra.test"}

func labHost(host string) bool {
	if host == portal || host == files {
		return true
	}
	for _, h := range extra {
		if host == h {
			return true
		}
	}
	return false
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}
func leaf(n int64, names ...string) tls.Certificate {
	key := must(ecdsa.GenerateKey(elliptic.P256(), rand.Reader))
	cert := &x509.Certificate{SerialNumber: big.NewInt(n), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(48 * time.Hour),
		DNSNames: names, IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, KeyUsage: x509.KeyUsageDigitalSignature}
	der := must(x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key))
	if err := os.WriteFile(fmt.Sprintf("leaf%d.der", n), der, 0600); err != nil {
		panic(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

var stallHandshake atomic.Bool

func vec(b []byte) []byte { return append(binary.BigEndian.AppendUint16(nil, uint16(len(b))), b...) }
func echKey(id byte) tls.EncryptedClientHelloKey {
	key := must(ecdh.X25519().GenerateKey(rand.Reader))
	// RFC 9849 ECHConfig using the standard X25519, HKDF-SHA256, AES-128-GCM suite.
	c := append([]byte{id, 0, 32}, vec(key.PublicKey().Bytes())...)
	c = append(c, 0, 4, 0, 1, 0, 1, 0, byte(len(outer)))
	c = append(c, outer...)
	c = append(c, 0, 0)
	version := binary.BigEndian.AppendUint16(nil, echExtension)
	return tls.EncryptedClientHelloKey{Config: append(version, vec(c)...), PrivateKey: key.Bytes()}
}

var accepted, rejected = echKey(1), echKey(2)
var active atomic.Pointer[proofTrial]
var sockets atomic.Int64
var progress atomic.Pointer[chan struct{}]

type connID struct{}
type transportKey struct{}
type trialKey struct{}

type proofTrial struct {
	id    int64
	begin string
}

func currentTrial() proofTrial {
	if trial := active.Load(); trial != nil {
		return *trial
	}
	return proofTrial{}
}

// Attribute certificate selection to the trial at TCP accept, even if the next
// page starts during the handshake. A rejected outer handshake carries no HTTP.
func (trial proofTrial) certificate(hello *tls.ClientHelloInfo, good, bad, untrusted *tls.Certificate) *tls.Certificate {
	reject := strings.HasSuffix(trial.begin, "-reject")
	switch {
	case hello.ServerName == outer && (reject || strings.HasSuffix(trial.begin, "-fallback")):
		stage, leaf := "rejected-ech-trusted", good
		if reject {
			stage, leaf = "rejected-ech-untrusted", untrusted
		}
		// Accepted ECH exposes the inner name here. The public name alone
		// would also match a plain handshake with no ECH offer.
		for _, extension := range hello.Extensions {
			if extension == echExtension {
				log.Printf("tls-stage %d %s", trial.id, stage)
				break
			}
		}
		return leaf
	case strings.HasSuffix(trial.begin, "-cert") && hello.ServerName == portal:
		log.Printf("tls-stage %d wrong-host", trial.id)
		return bad
	case strings.HasSuffix(trial.begin, "-reflected") && hello.ServerName == portal:
		log.Printf("tls-stage %d untrusted-leaf", trial.id)
		return untrusted
	}
	return good
}

func dns(w http.ResponseWriter, r *http.Request) {
	mode := strings.TrimPrefix(r.URL.Path, "/dns/")
	q, err := base64.RawURLEncoding.DecodeString(r.URL.Query().Get("dns"))
	if err != nil || len(q) < 17 || len(q) > 255 {
		w.WriteHeader(400)
		return
	}
	var parts []string
	for i := 12; i < len(q)-5; {
		n := int(q[i])
		i++
		if n == 0 || i+n > len(q)-5 {
			w.WriteHeader(400)
			return
		}
		parts = append(parts, string(q[i:i+n]))
		i += n
	}
	name := strings.Join(parts, ".")
	if !labHost(name) {
		w.WriteHeader(403)
		return
	}
	typ := binary.BigEndian.Uint16(q[len(q)-4:])
	if mode == "dnsfail" {
		log.Printf("dns %d %s %s %d 503", currentTrial().id, mode, name, typ)
		w.WriteHeader(503)
		return
	}
	log.Printf("dns %d %s %s %d", currentTrial().id, mode, name, typ)
	if mode == "slow" || mode == "cancel" {
		time.Sleep(900 * time.Millisecond)
	}
	var rr []byte
	switch typ {
	case 1:
		rr = []byte{93, 90, 80, 2}
	case 65:
		if mode != "plain" {
			k := accepted
			// Both trials receive the same unrecognized key. The server's
			// accepted key is not advertised as a retry configuration.
			if mode == "reject" || mode == "fallback" {
				k = rejected
			}
			rr = append([]byte{0, 1, 0, 0, 5}, vec(vec(k.Config))...)
		}
	}
	out := append([]byte(nil), q...)
	out[2], out[3] = 0x81, 0x80
	if rr != nil {
		out[7] = 1
		out = append(out, 0xc0, 12)
		out = append(out, q[len(q)-4:]...)
		out = append(out, 0, 0, 0, 30)
		out = append(out, vec(rr)...)
	}
	w.Header().Set("Content-Type", "application/dns-message")
	w.Write(out)
}

func control(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/plan":
		http.ServeFile(w, r, "plan.json")
	case "/mark":
		var m struct {
			ID          int64
			Begin       string
			Outcome     string
			Elapsed     *int
			Code        int
			Features    string
			Unsupported bool
			System      string
			Forced      bool
		}
		if json.NewDecoder(io.LimitReader(r.Body, 1024)).Decode(&m) != nil ||
			(m.Outcome == "ready" && (m.Elapsed == nil || *m.Elapsed < 0)) {
			w.WriteHeader(400)
			return
		}
		elapsed := 0
		if m.Elapsed != nil {
			elapsed = *m.Elapsed
		}
		if m.Begin != "" {
			ack := make(chan struct{}, 1)
			progress.Store(&ack)
			active.Store(&proofTrial{id: m.ID, begin: m.Begin})
			stallHandshake.Store(strings.HasSuffix(m.Begin, "-stall"))
		}
		if m.Outcome == "done" {
			log.Printf("route %s %t", m.System, m.Forced)
		}
		log.Printf("mark %d %s %s %d %d %s %t", m.ID, m.Begin, m.Outcome, elapsed, m.Code, m.Features, m.Unsupported)
	default:
		if strings.HasPrefix(r.URL.Path, "/dns/") {
			dns(w, r)
		} else {
			w.WriteHeader(404)
		}
	}
}

// Match the file control in page.html independently of the browser's boundary and other fields.
func validFileUpload(contentType string, body []byte) bool {
	kind, params, err := mime.ParseMediaType(contentType)
	if err != nil || kind != "multipart/form-data" || params["boundary"] == "" {
		return false
	}
	parts := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	found := false
	for {
		part, err := parts.NextRawPart()
		if err == io.EOF {
			return found
		}
		if err != nil {
			return false
		}
		disposition, fields, err := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		if err != nil || disposition != "form-data" {
			return false
		}
		if fields["name"] != "data" {
			continue
		}
		if found || fields["filename"] != "probe.txt" {
			return false
		}
		data, err := io.ReadAll(part)
		if err != nil || string(data) != "test-body" {
			return false
		}
		found = true
	}
}

func handle(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Host == "127.0.0.1:19443" {
		control(w, r)
		return
	}
	// Yuetan uses the actual TCP port in :authority. The browser's raw
	// tunnels retain the original authority. Only the mapped form carries a port.
	host := r.Host
	if mapped, ok := strings.CutSuffix(host, ":19443"); ok {
		if r.TLS == nil || r.TLS.ServerName != mapped {
			w.WriteHeader(403)
			return
		}
		host = mapped
	}
	if !labHost(host) {
		w.WriteHeader(403)
		return
	}
	path := r.URL.Path
	// A write belongs to its original page, even if a later page is active when its body finishes.
	owner := int64(0)
	if ids := r.URL.Query()["n"]; len(ids) == 1 {
		owner, _ = strconv.ParseInt(ids[0], 10, 64)
	}
	var body io.Reader = r.Body
	if path == "/stream" {
		// The browser won't send the suffix before a second stream observes this prefix.
		prefix := make([]byte, 5)
		if _, err := io.ReadFull(body, prefix); err != nil || string(prefix) != "test-" || r.ProtoMajor != 2 {
			w.WriteHeader(400)
			return
		}
		select {
		case *progress.Load() <- struct{}{}:
		default:
		}
		body = io.MultiReader(bytes.NewReader(prefix), body)
	}
	b, err := io.ReadAll(io.LimitReader(body, 6<<20))
	if err != nil {
		log.Printf("aborted %d", currentTrial().id)
		return
	}
	ok := true
	switch path {
	case "/fragment":
		ok = r.Header.Get("Range") == "bytes=2-5"
	case "/large", "/xhr-large":
		ok = len(b) == (4<<20)+19
		for i, x := range b {
			if x != byte(i%251) {
				ok = false
				break
			}
		}
	case "/form", "/form307":
		ok = string(b) == "x=1&x=2&action=go"
	case "/landed":
		hop, _ := r.Cookie("hop")
		ok = r.Method == "GET" || (string(b) == "x=1&x=2&action=go" && hop != nil && hop.Value == "yes")
	case "/one", "/two":
		ok = string(b) == path
	case "/file":
		ok = r.Method == http.MethodPost && validFileUpload(r.Header.Get("Content-Type"), b)
	case "/fetch", "/xhr", "/cross", "/denied", "/stream", "/write307", "/abort", "/frame-fetch", "/replayed", "/unreachable", "/reset":
		ok = r.Method == "OPTIONS" || string(b) == "test-body"
	}
	cookie, _ := r.Cookie("probe")
	internal := r.URL.Query().Has("__wz_form") || r.Header.Get("X-WZ-Body") != ""
	observed := currentTrial().id
	trial := observed
	if r.Method == http.MethodPost {
		trial = owner
	}
	log.Printf("hit %d %d %t %s %s %s %t %t %t %t %d %s %d", trial, r.Context().Value(connID{}), r.TLS.ECHAccepted, host, r.Method, path, ok, cookie != nil && cookie.Value == "yes", internal, r.Header.Get("Origin") == "https://"+portal, len(b), r.Proto, observed)
	if path == "/cross" && r.Header.Get("Origin") == "https://"+portal {
		w.Header().Set("Access-Control-Allow-Origin", "https://"+portal)
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type,X-WZ-Body,X-Probe")
		w.Header().Set("Access-Control-Allow-Methods", "POST")
		w.Header().Set("Access-Control-Max-Age", "0")
	}
	if r.Method == "OPTIONS" {
		if path == "/denied" {
			w.WriteHeader(403)
		} else {
			w.WriteHeader(204)
		}
		return
	}
	switch path {
	case "/stream-progress":
		select {
		case <-*progress.Load():
			w.WriteHeader(204)
		case <-time.After(4 * time.Second):
			w.WriteHeader(408)
		}
	case "/reset":
		// HTTP/2 resets only this stream. The next request should reuse the connection.
		panic(http.ErrAbortHandler)
	case "/fragment":
		w.Header().Set("Content-Range", "bytes 2-5/8")
		w.WriteHeader(http.StatusPartialContent)
		fmt.Fprint(w, "2345")
	case "/ranges":
		w.Header().Set("Content-Type", "text/html;charset=utf-8")
		fmt.Fprint(w, "<!doctype html><script>fetch('/fragment',{headers:{Range:'bytes=2-5'}}).then(async r=>{if(r.status===206 && r.headers.get('Content-Range')==='bytes 2-5/8' && await r.text()==='2345') window.ReactNativeWebView.postMessage('ready')})</script>")
	case "/origins":
		w.Header().Set("Content-Type", "text/html;charset=utf-8")
		fmt.Fprint(w, `<!doctype html><script>
		(async () => {
		  for (const host of ["files.peer.test", "sub.files.peer.test", "otherfiles.peer.test", "files.peer.test.extra.test"]) {
		    await fetch("https://" + host + "/check", {mode:"no-cors",credentials:"omit",cache:"no-store"});
		  }
		  window.ReactNativeWebView.postMessage("ready");
		})();
		</script>`)
		return
	case "/chunked":
		w.Header().Set("Content-Type", "text/html;charset=utf-8")
		fmt.Fprint(w, `<!doctype html><script>
		(async () => {
		  const r = await fetch('/parts', {cache: 'no-store'});
		  if (r.ok && r.headers.get('X-Document') === 'yes' && !r.headers.has('X-Local')
		      && !r.headers.has('Trailer') && await r.text() === 'part1-part2')
		    window.ReactNativeWebView.postMessage('ready');
		})();
		</script>`)
	case "/parts":
		w.Header().Set("Content-Type", "text/plain")
		// net/http replaces Connection with just "close" for a closing request
		// unless the response already includes it. Keep X-Local nominated on the wire.
		w.Header().Set("Connection", "X-Local, close")
		w.Header().Set("X-Local", "hop")
		w.Header().Set("X-Document", "yes")
		w.Header().Set("Trailer", "X-End")
		fmt.Fprint(w, "part1-")
		w.(http.Flusher).Flush()
		fmt.Fprint(w, "part2")
		w.Header().Set("X-End", "complete")
	case "/suite", "/ready", "/landed", "/forms", "/forms307", "/files", "/callback", "/parallel", "/cancel":
		w.Header().Set("Content-Type", "text/html;charset=utf-8")
		w.Header().Set("Set-Cookie", "probe=yes; Secure; HttpOnly; Path=/; SameSite=Lax")
		if path == "/forms307" {
			w.Header().Add("Set-Cookie", "hop=; Max-Age=0; Path=/landed; HttpOnly; Secure")
		}
		if path == "/ready" {
			w.Header().Set("Connection", "close")
		}
		w.Write(must(os.ReadFile("page.html")))
	case "/start":
		http.Redirect(w, r, "/next", 302)
	case "/next":
		http.Redirect(w, r, "/landed", 307)
	case "/auth":
		http.Redirect(w, r, "https://"+files+"/return", 302)
	case "/return":
		http.Redirect(w, r, "https://"+portal+"/callback", 302)
	case "/file", "/form":
		if path == "/file" && !ok {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		http.Redirect(w, r, "/landed", 303)
	case "/form307":
		w.Header().Set("Set-Cookie", "hop=yes; Path=/landed; HttpOnly; Secure")
		http.Redirect(w, r, fmt.Sprintf("/landed?n=%d", owner), 307)
	case "/write307":
		http.Redirect(w, r, fmt.Sprintf("/replayed?n=%d", owner), 307)
	case "/asset.js":
		w.Header().Set("Content-Type", "application/javascript")
		fmt.Fprint(w, "window.probeAsset=true")
	case "/unreachable":
		// A dropped connection after receiving a write must not cause a retry.
		r.Context().Value(transportKey{}).(net.Conn).Close()
		panic(http.ErrAbortHandler)
	case "/abort":
		time.Sleep(800 * time.Millisecond)
	case "/worker.js":
		w.Header().Set("Content-Type", "application/javascript")
		fmt.Fprint(w, "self.addEventListener('install',e=>e.waitUntil(fetch('/sw-fetch')))")
	case "/child":
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, "<script>fetch('/frame-fetch?n=%d',{method:'POST',body:'test-body'})</script>", owner)
	case "/socket":
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			w.WriteHeader(400)
			return
		}
		h := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		conn, buf, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		fmt.Fprintf(buf, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", base64.StdEncoding.EncodeToString(h[:]))
		buf.Write([]byte{0x88, 0x02, 3, 232})
		buf.Flush()
	default:
		fmt.Fprint(w, "ok")
	}
}

func main() {
	log.SetFlags(0)
	names := append([]string{portal, files, outer}, extra...)
	// Matching hostname, independent signer deliberately absent from the test APK.
	wrongRole := leaf(3, portal, outer)
	good, bad := leaf(1, names...), leaf(2, outer)
	cfg := &tls.Config{MinVersion: tls.VersionTLS13, SessionTicketsDisabled: true, EncryptedClientHelloKeys: []tls.EncryptedClientHelloKey{accepted}, GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
		trial := hello.Context().Value(trialKey{}).(proofTrial)
		return trial.certificate(hello, &good, &bad, &wrongRole), nil
	}}
	cfg.NextProtos = []string{"h2", "http/1.1"}
	legacy := cfg.Clone()
	legacy.NextProtos = []string{"http/1.1"}
	cfg.GetConfigForClient = func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		trial := hello.Context().Value(trialKey{}).(proofTrial)
		if hello.ServerName == portal && strings.HasSuffix(trial.begin, "-stall") && stallHandshake.Swap(false) {
			log.Printf("stall-handshake %d", trial.id)
			time.Sleep(10 * time.Second)
		}
		if strings.HasSuffix(trial.begin, "-http1") && hello.ServerName == portal {
			return legacy, nil
		}
		return nil, nil
	}
	listener := must(tls.Listen("tcp4", "127.0.0.1:19443", cfg))
	s := http.Server{Handler: http.HandlerFunc(handle), ReadHeaderTimeout: 8 * time.Second, IdleTimeout: 12 * time.Second, ConnContext: func(ctx context.Context, c net.Conn) context.Context {
		ctx = context.WithValue(ctx, trialKey{}, currentTrial())
		return context.WithValue(context.WithValue(ctx, transportKey{}, c), connID{}, sockets.Add(1))
	}}
	log.Print("ready")
	log.Fatal(s.Serve(listener))
}
