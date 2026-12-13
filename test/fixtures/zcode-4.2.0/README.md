# ZCode 4.2.0 background work captures

Recorded 2026-12-13 from one real app-server session per file (glm-flash, throwaway repo). One JSON object per line, in
arrival order, `atMs` from the start of the recording. Three kinds of line:

- `note`: a notification. Runs of `stream.chunk` from the same session are collapsed to the first one.
- `read`: a `session/read` result, cut to session status and the projection's `status`, `turnCount`, `currentTurnId`
  and `backgroundJobs` (cut to the fields shown). Unchanged repeats are dropped.
- `messages`: a `session/messages` result, cut to identity, part types, tool status and the start of texts. Host context
  messages keep their place but not their text. Unchanged repeats are dropped.

`background-subagent.jsonl`: the model launched one `Agent` call, which ZCode 4.2.0 always runs in the background, and
ended its turn. `background-command.jsonl`: the same with `Bash` and `run_in_background: true`.

What both show: the launching turn ends with `step-finish(stop)` and the session goes `idle` while the job is still
`running` in `backgroundJobs`. When the job ends, ZCode adds a user message that starts with `<task-notification>` and
carries the job's `<task-id>`, opens a new turn by itself, and the assistant's later messages have that user message as
their parent. A subagent's own stream and model-request notifications carry its `childSessionId` as `sessionId`.
