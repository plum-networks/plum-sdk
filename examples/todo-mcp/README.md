# todo-mcp — AI tools example

The smallest app whose features an AI client such as Claude can use through
the box's `/mcp` endpoint. It is the pattern a to-do app like Tickr follows:
three tools declared in `manifest.json` under `mcp`, answered by a Go service
built on [`plumsvc`](../../plumsvc).

| Tool (published as) | What |
|---|---|
| `dev.example.todo.add_task` | add a task, with an optional due date-time |
| `dev.example.todo.list_tasks` | open tasks, soonest due first (read-only) |
| `dev.example.todo.complete_task` | mark one done |

How a call reaches the app:

1. The box owner adds the box as a connector in Claude
   (`https://<name>.plumbox.me/mcp`) and signs in on the box.
2. The consent page lists the box's files and every app that declares tools;
   the owner ticks the ones Claude may use.
3. Claude calls `dev.example.todo.add_task`. The box checks the grant and
   `service:call`, then POSTs the arguments to `/mcp/add_task` on this
   service with the usual `X-Plum-*` identity headers plus `X-Plum-Via: mcp`.

```sh
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -o todo-svc .
go test ./...
```

Keep tool descriptions plain and specific: the AI decides when to call a
tool from its description alone. Mark every tool's `annotations` honestly
(`readOnlyHint` for tools that change nothing, `destructiveHint` for ones that
delete or overwrite); AI clients use them to decide when to ask the person
first, and the store reviews them.
