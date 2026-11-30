// Package httpjson writes JSON responses.
package httpjson

import (
	"encoding/json"
	"net/http"
)

// Write answers with a JSON body that must not be cached.
func Write(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
