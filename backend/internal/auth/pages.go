package auth

import (
	"html/template"
	"log"
	"net/http"
)

type approvePage struct{ DeviceName, Subject, Grant string }
type messagePage struct{ Message string }

const messageCSP = "default-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

// The pages have no inline script or style, so the CSP needs none.
var approveTmpl = template.Must(template.New("approve").Parse(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cloud Backup</title>
<link rel="stylesheet" href="/backup/style.css">
</head>
<body>
<p>Allow this desktop app to back up and restore files for {{.Subject}}?</p>
<p>Device name:</p>
<p><bdi>{{.DeviceName}}</bdi></p>
<form method="post" action="` + PathDeviceApprove + `">
<input type="hidden" name="grant" value="{{.Grant}}">
<button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>
</body>
</html>
`))

var messageTmpl = template.Must(template.New("message").Parse(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cloud Backup</title>
<link rel="stylesheet" href="/backup/style.css">
</head>
<body>
<p>{{.Message}}</p>
</body>
</html>
`))

// approveCSP lets the approval form post back to the desktop app's loopback
// listener. Chrome checks form-action against the redirect after the submit.
func approveCSP(port int) string {
	return "default-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' " + loopbackOrigin(port)
}

// renderMessage expects the caller to have set the page headers already.
func renderMessage(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", messageCSP)
	w.WriteHeader(status)
	if err := messageTmpl.Execute(w, messagePage{Message: msg}); err != nil {
		log.Printf("warn: render message page failed: %v", err)
	}
}

// renderApprove expects the caller to have set the page headers already.
func renderApprove(w http.ResponseWriter, port int, p approvePage) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", approveCSP(port))
	w.WriteHeader(http.StatusOK)
	if err := approveTmpl.Execute(w, p); err != nil {
		log.Printf("warn: render approve page failed: %v", err)
	}
}
