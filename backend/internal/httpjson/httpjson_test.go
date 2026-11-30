package httpjson

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWrite(t *testing.T) {
	rec := httptest.NewRecorder()
	Write(rec, http.StatusCreated, map[string]any{"name": "docs", "id": 7})

	require.Equal(t, http.StatusCreated, rec.Code)
	// Result holds the headers as they were when the status was sent.
	sent := rec.Result().Header
	require.Equal(t, "application/json", sent.Get("Content-Type"))
	require.Equal(t, "no-store", sent.Get("Cache-Control"))
	require.JSONEq(t, `{"name":"docs","id":7}`, rec.Body.String())
}
