package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"log"
	"mime/multipart"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

func TestLoopbackAuthority(t *testing.T) {
	var events bytes.Buffer
	defer log.SetOutput(log.Writer())
	defer log.SetFlags(log.Flags())
	log.SetFlags(0)
	log.SetOutput(&events)
	for _, sample := range []struct {
		authority, sni, expected string
	}{
		{portal, portal, portal},
		{portal + ":19443", portal, portal},
		{extra[1] + ":19443", extra[1], extra[1]},
		{portal + ":19443", files, ""},
		{portal + ":19443", "", ""},
		{portal + ":19444", portal, ""},
		{outer + ":19443", outer, ""},
		{"other.test:19443", "other.test", ""},
	} {
		events.Reset()
		r := httptest.NewRequest("GET", "https://"+sample.authority+"/check", nil)
		r.TLS.ServerName = sample.sni
		w := httptest.NewRecorder()
		handle(w, r.WithContext(context.WithValue(r.Context(), connID{}, int64(7))))
		if sample.expected == "" {
			if w.Code != 403 || events.Len() != 0 {
				t.Errorf("accepted invalid authority %s with SNI %s", sample.authority, sample.sni)
			}
			continue
		}
		fields := strings.Fields(events.String())
		if w.Code != 200 || len(fields) != 14 || fields[0] != "hit" || fields[4] != sample.expected {
			t.Errorf("missing receipt for %s with SNI %s", sample.authority, sample.sni)
		}
	}
}

func TestFileUploadEvidence(t *testing.T) {
	var events, payload bytes.Buffer
	defer log.SetOutput(log.Writer())
	defer log.SetFlags(log.Flags())
	log.SetFlags(0)
	log.SetOutput(&events)
	form := multipart.NewWriter(&payload)
	if err := form.WriteField("x", "1"); err != nil {
		t.Fatal(err)
	}
	part := must(form.CreateFormFile("data", "probe.txt"))
	must(part.Write([]byte("test-body")))
	if err := form.Close(); err != nil {
		t.Fatal(err)
	}
	body := payload.String()
	contentType := form.FormDataContentType()
	for _, sample := range []struct {
		name, contentType, body string
		valid                   bool
	}{
		{"valid", contentType, body, true},
		{"ordinary POST", "text/plain", "test-body", false},
		{"field only", contentType, strings.Replace(body, `; filename="probe.txt"`, "", 1), false},
		{"wrong field", contentType, strings.Replace(body, `name="data"`, `name="other"`, 1), false},
		{"wrong filename", contentType, strings.Replace(body, "probe.txt", "other.txt", 1), false},
		{"truncated", contentType, strings.Replace(body, "test-body", "test-bod", 1), false},
		{"extra bytes", contentType, strings.Replace(body, "test-body", "test-body!", 1), false},
		{"duplicate", contentType, body[:strings.LastIndex(body, "--"+form.Boundary())] + body, false},
		{"incomplete boundary", contentType, body[:len(body)-6], false},
	} {
		events.Reset()
		r := httptest.NewRequest("POST", "https://"+portal+"/file?n=121", strings.NewReader(sample.body))
		r.Header.Set("Content-Type", sample.contentType)
		w := httptest.NewRecorder()
		handle(w, r.WithContext(context.WithValue(r.Context(), connID{}, int64(7))))
		fields := strings.Fields(events.String())
		if len(fields) != 14 || fields[7] != strconv.FormatBool(sample.valid) || (w.Code == 303) != sample.valid {
			t.Errorf("%s: expected exact receipt and redirect only for a valid upload", sample.name)
		}
	}
}

func TestWriteOwnership(t *testing.T) {
	var events bytes.Buffer
	defer log.SetOutput(log.Writer())
	defer log.SetFlags(log.Flags())
	defer active.Store(active.Load())
	log.SetFlags(0)
	log.SetOutput(&events)
	active.Store(&proofTrial{id: 121})
	request := func(method, path, body string) *httptest.ResponseRecorder {
		events.Reset()
		r := httptest.NewRequest(method, "https://"+portal+path, strings.NewReader(body))
		w := httptest.NewRecorder()
		handle(w, r.WithContext(context.WithValue(r.Context(), connID{}, int64(7))))
		return w
	}
	for _, sample := range []struct{ query, owner string }{
		{"?n=121", "121"},
		{"?n=120", "120"},
		{"?n=120&n=121", "0"},
		{"", "0"},
	} {
		request("POST", "/form"+sample.query, "x=1&x=2&action=go")
		fields := strings.Fields(events.String())
		if len(fields) != 14 || fields[0] != "hit" || fields[1] != sample.owner || fields[13] != "121" {
			t.Errorf("write %q lost its owner or observation window", sample.query)
		}
	}
	for _, hop := range []struct{ from, to string }{{"/form307", "/landed"}, {"/write307", "/replayed"}} {
		w := request("POST", hop.from+"?n=120", "x=1&x=2&action=go")
		if w.Code != 307 || w.Header().Get("Location") != hop.to+"?n=120" {
			t.Errorf("redirect %s lost its owner", hop.from)
		}
	}
	if !strings.Contains(request("GET", "/child?n=120", "").Body.String(), "/frame-fetch?n=120") {
		t.Error("child frame lost its owner")
	}
}

func TestReadyRequiresElapsed(t *testing.T) {
	var events bytes.Buffer
	defer log.SetOutput(log.Writer())
	log.SetOutput(&events)
	for _, sample := range []struct {
		field string
		want  int
	}{
		{"", 400},
		{`,"elapsed":null`, 400},
		{`,"elapsed":-1`, 400},
		{`,"elapsed":1.5`, 400},
		{`,"elapsed":0`, 200},
		{`,"elapsed":7999`, 200},
	} {
		events.Reset()
		body := `{"id":129,"outcome":"ready"` + sample.field + "}"
		w := httptest.NewRecorder()
		control(w, httptest.NewRequest("POST", "/mark", strings.NewReader(body)))
		if w.Code != sample.want || (events.Len() > 0) != (sample.want == 200) {
			t.Errorf("ready mark %q returned %d, expected %d and only valid marks logged", sample.field, w.Code, sample.want)
		}
	}
}

func TestHandshakeEvidence(t *testing.T) {
	var events bytes.Buffer
	defer log.SetOutput(log.Writer())
	defer log.SetFlags(log.Flags())
	log.SetFlags(0)
	log.SetOutput(&events)
	var good, wrongHost, untrusted tls.Certificate
	for _, sample := range []struct {
		mode, name string
		offer      bool
		leaf       *tls.Certificate
		stage      string
	}{
		{"reject", outer, true, &untrusted, "rejected-ech-untrusted"},
		{"reject", outer, false, &untrusted, ""},
		{"reject", portal, true, &good, ""},
		{"fallback", outer, true, &good, "rejected-ech-trusted"},
		{"fallback", outer, false, &good, ""},
		{"fallback", portal, true, &good, ""},
		{"cert", portal, true, &wrongHost, "wrong-host"},
		{"cert", outer, true, &good, ""},
		{"reflected", portal, true, &untrusted, "untrusted-leaf"},
		{"accept", portal, true, &good, ""},
	} {
		events.Reset()
		trial := proofTrial{id: 109, begin: "browser-ready-" + sample.mode}
		hello := &tls.ClientHelloInfo{ServerName: sample.name}
		if sample.offer {
			hello.Extensions = []uint16{0, echExtension}
		}
		leaf := trial.certificate(hello, &good, &wrongHost, &untrusted)
		want := ""
		if sample.stage != "" {
			want = "tls-stage 109 " + sample.stage + "\n"
		}
		if leaf != sample.leaf || events.String() != want {
			t.Errorf("incorrect leaf or stage for %s %s (offer=%t)", sample.mode, sample.name, sample.offer)
		}
	}
}

func TestResolutionEvidence(t *testing.T) {
	var events bytes.Buffer
	defer log.SetOutput(log.Writer())
	defer log.SetFlags(log.Flags())
	defer active.Store(active.Load())
	log.SetFlags(0)
	log.SetOutput(&events)
	active.Store(&proofTrial{id: 130})
	for _, mode := range []string{"fallback", "reject", "accept", "dnsfail"} {
		for _, typ := range []uint16{1, 65} {
			events.Reset()
			q := make([]byte, 12)
			q[5] = 1
			for _, part := range strings.Split(portal, ".") {
				q = append(q, byte(len(part)))
				q = append(q, part...)
			}
			q = binary.BigEndian.AppendUint16(append(q, 0), typ)
			q = append(q, 0, 1)
			r := httptest.NewRequest("GET", "/dns/"+mode+"?dns="+base64.RawURLEncoding.EncodeToString(q), nil)
			w := httptest.NewRecorder()
			dns(w, r)
			if mode == "dnsfail" {
				if w.Code != 503 || !strings.HasSuffix(events.String(), " "+strconv.Itoa(int(typ))+" 503\n") {
					t.Errorf("missing DoH failure for type %d", typ)
				}
				continue
			}
			want := []byte{93, 90, 80, 2}
			if typ == 65 {
				key := rejected
				if mode == "accept" {
					key = accepted
				}
				want = vec(vec(key.Config))
			}
			if w.Code != 200 || !bytes.HasSuffix(w.Body.Bytes(), want) {
				t.Errorf("unexpected %s record for type %d", mode, typ)
			}
		}
	}
}
