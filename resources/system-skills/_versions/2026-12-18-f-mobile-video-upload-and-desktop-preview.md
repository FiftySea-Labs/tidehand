# 2026-12-18f · Mobile Video Upload, Picker Modal Handoff & Desktop Video Preview

- Fixed iOS `DocumentPicker` modal-dismiss race (`PickingInProgressException`) by routing `BotAttachSheet` native picker triggers through `queueModalAfterDismiss` with a single-flight picker guard and error-toned toast feedback.
- Enabled video selection from Mobile Photos (`mediaTypes: ['images', 'videos']`) with pre-read size validation, direct binary reads, native SHA-256 hashing, and raised remote chunked upload limit from 20 MiB to 50 MiB (matching local Host storage).
- Added Host video MIME extension mapping and Desktop in-app HTML5 video playback over `tidehand-preview://` with HTTP `Range` (`206 Partial Content`) streaming across chat attachments, Flow artifacts, Library previews, and local Workspace files.
