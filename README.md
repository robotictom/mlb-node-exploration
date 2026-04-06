# MLB Node Exploration

Node.js script for retrieving MLB Stats API data that can run as a CLI or AWS Lambda handler, and can optionally trigger an external action.

## What it does

- Lists all MLB teams with team IDs (`get_teams`)
- Fetches live-game win probability for a team (`get_win_probability`)
- Fetches the first scheduled game status for a team and returns a normalized status object (`get_active_game`)
- Optionally invokes an external local module or Lambda for color/on-off actions (`--callExternal`)

## Requirements

- Node.js 18+
- npm

## Install

```bash
npm install
```

## Configuration

The app loads environment variables from `.env` in the project root.

```env
# Optional, default: local
# local = import local module and run runGoveeControl
# lambda = invoke another AWS Lambda function
EXTERNAL_CALL_TARGET=local

# Optional, default: ./../govee-node-lambda/goveeControl
GOVEE_CONTROL_DIR=./../govee-node-lambda/goveeControl

# Optional, default: empty (Node resolves directory entrypoint)
GOVEE_CONTROL_FILE=goveeControl.js

# Required when EXTERNAL_CALL_TARGET=lambda
EXTERNAL_LAMBDA_FUNCTION_NAME=my-govee-lambda

# Optional aliases/settings for lambda invocation
EXTERNAL_LAMBDA_FUNCTION_ARN=arn:aws:lambda:us-east-1:123456789012:function:my-govee-lambda
EXTERNAL_LAMBDA_REGION=us-east-1
EXTERNAL_LAMBDA_INVOCATION_TYPE=Event

# Optional, default: 30
# Single game window used for both pregame and final-postgame logic
GAME_WINDOW_MINUTES=30
```

## Usage

```bash
node mlb-api.js --event <event> [options]
```

Lambda handler:

```js
// Handler: mlb-api.handler
```

Example Lambda event payload:

```json
{
    "event": "get_active_game",
    "team": "147",
    "callExternal": true
}
```

## Events

### `get_teams`

Lists all MLB teams and team IDs.

```bash
node mlb-api.js --event get_teams
```

### `get_win_probability`

Gets current win probability for the specified team.

```bash
node mlb-api.js --event get_win_probability --team <teamId>
```

Optional explicit game:

```bash
node mlb-api.js --event get_win_probability --team 147 --gamePk 823158
```

### `get_active_game`

Returns a single consolidated output object for all handled game states (`Preview`, `Live`, `Final`).

```bash
node mlb-api.js --event get_active_game --team <teamId>
```

### `test_call_external`

Calls the external path directly with color `#0000FF`.

```bash
node mlb-api.js --event test_call_external
```

## External action behavior

Add `--callExternal` to execute the configured external action.

```bash
node mlb-api.js --event get_active_game --team 147 --callExternal
```

External payload shape:

- `event: "set_color"` with `hex` (uppercase, no `#`) when setting a color
- `event: "turn_off"` with no `hex` when turning device off

`get_active_game` action logic by status:

- `Preview`
- If now is within pregame window (`gameDate - GAME_WINDOW_MINUTES` through game start): sends `set_color` with `#FFFF00`
- If before that window: no external call
- `Live`
- Calls win-probability flow and sends `set_color` using computed probability color
- `Final`
- If team won and now is within postgame window (`game end time` through `+ GAME_WINDOW_MINUTES`): sends `set_color` with `#003087`
- Otherwise sends `turn_off`

## Retry interval behavior (`get_active_game`)

`retryInterval` is included in the `get_active_game` result and surfaced at Lambda top-level response as `retryInterval`.

Rules:

- Before pregame window: seconds until pregame window start (`gameDate - GAME_WINDOW_MINUTES`), minimum `60`
- During pregame window: seconds until game start, minimum `60`
- Live game: always `60`
- Final game, team win within postgame window: seconds until postgame window end, minimum `60`

Minimum retry interval is always `60` seconds when computed.

## Lambda response shape

Success response:

```json
{
    "statusCode": 200,
    "team": "147",
    "retryInterval": 60,
    "body": "{\"ok\":true,\"event\":\"get_active_game\",\"result\":{...}}"
}
```

Error response:

```json
{
    "statusCode": 500,
    "body": "{\"ok\":false,\"event\":\"get_active_game\",\"error\":\"...\"}"
}
```

## CLI options

- `-e, --event <type>`: required; one of `get_teams`, `get_win_probability`, `get_active_game`, `test_call_external`
- `--team <team_id>`: required for `get_win_probability` and `get_active_game`
- `--gamePk <game_pk>`: optional for `get_win_probability`
- `--callExternal`: optional flag to trigger external action
- `-h, --help`: show help

## Notes

- The script exports both `runEvent` and `handler`.
- `get_active_game` uses `status.abstractGameState` (`Preview`, `Live`, `Final`) rather than a status mapping table.
