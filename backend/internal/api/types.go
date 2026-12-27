package api

type errorResp struct {
	Error string `json:"error"`
}
type versionJSON struct {
	ID                    int64  `json:"id"`
	Version               int    `json:"version"`
	SHA256                string `json:"sha256"`
	Size                  int64  `json:"size"`
	MtimeMs               int64  `json:"mtime_ms"`
	CreatedAt             int64  `json:"created_at"`
	RestoredFromVersionID *int64 `json:"restored_from_version_id"`
	DeviceName            string `json:"device_name"`
}
type fileJSON struct {
	Path         string      `json:"path"`
	MissingSince *int64      `json:"missing_since"`
	Current      versionJSON `json:"current"`
}
type folderJSON struct {
	ID           int64  `json:"id"`
	Name         string `json:"name"`
	CreatedAt    int64  `json:"created_at"`
	FileCount    int64  `json:"file_count"`
	TotalBytes   int64  `json:"total_bytes"`
	MissingCount int64  `json:"missing_count"`
	LastBackupAt *int64 `json:"last_backup_at"`

	LastCheckedAt *int64 `json:"last_checked_at"`
	NewestFileAt  *int64 `json:"newest_file_at"`

	MissingFileCount int64 `json:"missing_file_count"`

	ConflictCheck bool `json:"conflict_check"`
}
type exclusionsJSON struct {
	Patterns []string `json:"patterns"`
}
type treeEntryJSON struct {
	Name         string    `json:"name"`
	Type         string    `json:"type"` // "dir" | "file"
	File         *fileJSON `json:"file,omitempty"`
	MissingSince *int64    `json:"missing_since,omitempty"` // dir entries only
}
type dirJSON struct {
	Path         string `json:"path"`
	MissingSince *int64 `json:"missing_since"`
}
type sessionResp struct {
	Subject    string `json:"subject"`
	AccountID  string `json:"account_id"`
	Kind       string `json:"kind"`
	DeviceName string `json:"device_name"`
	SessionID  int64  `json:"session_id"`
}
type deviceJSON struct {
	ID         int64  `json:"id"`
	DeviceName string `json:"device_name"`
	CreatedAt  int64  `json:"created_at"`
	LastUsedAt int64  `json:"last_used_at"`
	Current    bool   `json:"current"`
}
type scanEntryJSON struct {
	Path                  string  `json:"path"`
	Kind                  string  `json:"kind,omitempty"` // "" or "file" for a file, "dir" for a directory
	SHA256                string  `json:"sha256"`
	Size                  int64   `json:"size"`
	MtimeMs               int64   `json:"mtime_ms"`
	RestoredFromVersionID *int64  `json:"restored_from_version_id,omitempty"`
	BaseSHA256            *string `json:"base_sha256,omitempty"`
}
type scanResultJSON struct {
	Path    string       `json:"path"`
	Status  string       `json:"status"` // files: "unchanged" | "linked" | "upload" | "conflict"; dirs: "unchanged" | "created"
	InBin   bool         `json:"in_bin"`
	Current *versionJSON `json:"current,omitempty"`
}
type uploadResp struct {
	VersionID int64 `json:"version_id"`
	Version   int   `json:"version"`
	Created   bool  `json:"created"`
	InBin     bool  `json:"in_bin"`
}
type historyJSON struct {
	VersionID             int64  `json:"version_id"`
	FolderID              int64  `json:"folder_id"`
	FolderName            string `json:"folder_name"`
	Path                  string `json:"path"`
	Version               int    `json:"version"`
	Size                  int64  `json:"size"`
	CreatedAt             int64  `json:"created_at"`
	DeviceName            string `json:"device_name"`
	RestoredFromVersionID *int64 `json:"restored_from_version_id"`
}
type trashedResp struct {
	TrashID int64  `json:"trash_id"`
	Kind    string `json:"kind"`
}
type trashItemJSON struct {
	ID         int64  `json:"id"`
	Kind       string `json:"kind"` // "file" | "version" | "folder" | "all"
	FolderID   int64  `json:"folder_id"`
	FolderName string `json:"folder_name"`
	Path       string `json:"path"`
	Version    int    `json:"version"`
	Label      string `json:"label"`
	DeletedAt  int64  `json:"deleted_at"`
	DaysLeft   int64  `json:"days_left"`
	Size       int64  `json:"size"`
	Conflict   bool   `json:"conflict"`
}
type binResp struct {
	Items     []trashItemJSON `json:"items"`
	TotalSize int64           `json:"total_size"`
}
type restoreResp struct {
	Kind string `json:"kind"`
	Path string `json:"path"`
}
type importFailureJSON struct {
	Path  string `json:"path"`
	Error string `json:"error"`
}
type importStatusJSON struct {
	FolderID   int64               `json:"folder_id"`
	Running    bool                `json:"running"`
	StartedAt  *int64              `json:"started_at"`
	FinishedAt *int64              `json:"finished_at"`
	Ingested   int64               `json:"ingested"`
	Bytes      int64               `json:"bytes"`
	Skipped    int64               `json:"skipped"`
	Changing   int64               `json:"changing"`
	Ignored    int64               `json:"ignored"`
	Failed     int64               `json:"failed"`
	Failures   []importFailureJSON `json:"failures"`
	Error      string              `json:"error"`
}
