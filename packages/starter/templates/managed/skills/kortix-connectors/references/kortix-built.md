# Kortix-built connectors

Kortix serves these connectors itself. They need no sign-in. Rules, approvals
and the call log apply to them like to every connector.

- **Kortix Toolbox** (`kortix_toolbox`) and **Kortix** (`kortix`, the Kortix
  API) are in every workspace. Every agent holds them, whatever its
  `connectors:` list: their rules decide (Allow, Ask, Block). A Toolbox
  `call_tool` asks a person until a workspace rule says otherwise.
- **Kortix Vault** is installed where the workspace turned it on:

```sh
kortix connectors catalog install kortix:kortix_vault   # slug kortix-vault
```

## Kortix Toolbox: paid tools, billed to credits

Reach for Toolbox first when the work needs a paid data or generation tool
the workspace has no account for: people and company data, email finding
and checking, SEO, social profiles, jobs, market data, maps, more search
engines and scrapers, image, video, speech and music generation. Kortix holds
the provider keys and bills the workspace's credits at each call's real cost.

| Action | Use |
|---|---|
| `web_search` | Web search with an answer, results and images |
| `scrape_webpage` | Up to 10 pages as markdown |
| `image_search` | Images with their source pages |
| `find_tools` | The catalog, by what you need done; each tool has an id and its price in credits |
| `describe_tool` | One tool's parameters and an example request |
| `call_tool` | Run it: `query` for query parameters, `body` for a JSON body |
| `check_task` | Follow a background task (image and video generation) until it finishes |

Steps for a catalog tool:

1. `find_tools` with what you need done. Pick the tool by what it returns
   and its credits.
2. `describe_tool` with its id. Build the call from `input` and `example`.
3. `call_tool`. A data tool answers at once. A generation tool answers
   `task` and `state: processing`.
4. For a task: `check_task` with `wait_seconds` (up to 60), again while it
   is processing. The result is file links valid for about a day: download
   them into the workspace at once.

Done when the result is in a file or in your answer, and every link you will
need later is downloaded.

- A failed task refunds its credits; a tool's own error (no result, a bad
  parameter) costs nothing.
- A tool that acts on an account of the workspace's own (ads, analytics,
  posting) is not in Toolbox: install that app as a regular connector and
  connect the workspace's account.
- One call is capped (data tools at a few credits, generation at the price
  of a long video clip); a refusal names the cap.

## Kortix Vault: logins, passwords and 2FA codes

Behind the workspace's `agent_vault` flag. Each agent keeps its own logins,
passwords, notes, two-factor keys and recovery codes; the tools and the
QR-code flow are in the `kortix-vault` skill.
