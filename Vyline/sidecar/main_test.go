package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTailnetProxyBlocksPluginManagement(t *testing.T) {
	upstreamCalled := false
	upstream := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamCalled = true
		w.WriteHeader(http.StatusOK)
	})
	handler := newTailnetProxyHandler(upstream)

	blockedPaths := []string{
		"/api/plugins",
		"/api/plugins/",
		"/api/plugins/install",
		"/api/plugins/my.plugin/enable",
		"/api/foo/../plugins/install",
		"/API/PLUGINS/install",
	}
	for _, p := range blockedPaths {
		upstreamCalled = false
		req := httptest.NewRequest(http.MethodPost, "http://vyline.ts.net:3000"+p, nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for %s, got %d", p, rec.Code)
		}
		if upstreamCalled {
			t.Fatalf("upstream should not be called for blocked path %s", p)
		}
	}

	// Positive control: normal Vyline API requests still reach the upstream proxy.
	upstreamCalled = false
	req := httptest.NewRequest(http.MethodGet, "http://vyline.ts.net:3000/api/v1/status", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !upstreamCalled {
		t.Fatalf("expected 200 and upstream call for /api/v1/status, got %d (called=%v)", rec.Code, upstreamCalled)
	}
}
