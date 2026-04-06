#!/usr/bin/env node

/**
 * mlb-api.js
 *
 * Usage (CLI):
 *   node mlb-api.js --event get_teams // display list of MLB teams w/ their API teamId
 *   node mlb-api.js --event get_win_probability --team <teamId> [--gamePk <gamePk>] // get current win probability for team
 *   node mlb-api.js --event get_active_game --team <teamId> // return first game details for team from schedule endpoint
 *   node mlb-api.js --event get_win_probability --team <teamId> [--gamePk <gamePk>] --callExternal // get current win probability and run external action (local module or lambda)
 *   node mlb-api.js --event test_call_external // run external action with blue color for testing
 *
 */

require('dotenv').config({ path: __dirname + `/.env` });

const axios = require('axios');
const { program } = require('commander');
const path = require('path');

const GOVEE_CONTROL_DIR = process.env.GOVEE_CONTROL_DIR || './../govee-node-lambda/goveeControl';
const GOVEE_CONTROL_FILE = process.env.GOVEE_CONTROL_FILE || '';
const EXTERNAL_CALL_TARGET = (process.env.EXTERNAL_CALL_TARGET || 'local').toLowerCase();
const EXTERNAL_LAMBDA_FUNCTION_NAME =
    process.env.EXTERNAL_LAMBDA_FUNCTION_NAME || process.env.EXTERNAL_LAMBDA_FUNCTION_ARN || '';
const EXTERNAL_LAMBDA_REGION = process.env.EXTERNAL_LAMBDA_REGION || process.env.AWS_REGION;
const EXTERNAL_LAMBDA_INVOCATION_TYPE = process.env.EXTERNAL_LAMBDA_INVOCATION_TYPE || 'Event';
const GAME_WINDOW_MINUTES = Number.isFinite(Number(process.env.GAME_WINDOW_MINUTES))
    ? Number(process.env.GAME_WINDOW_MINUTES)
    : 30;
let runGoveeControlFn;
let lambdaClient;
let InvokeCommandCtor;

function getRunGoveeControl() {
    if (runGoveeControlFn) {
        return runGoveeControlFn;
    }

    const modulePath = GOVEE_CONTROL_FILE
        ? path.resolve(__dirname, GOVEE_CONTROL_DIR, GOVEE_CONTROL_FILE)
        : path.resolve(__dirname, GOVEE_CONTROL_DIR);
    const goveeModule = require(modulePath);

    if (typeof goveeModule.runGoveeControl !== 'function') {
        throw new Error(`runGoveeControl not found in module: ${modulePath}`);
    }

    runGoveeControlFn = goveeModule.runGoveeControl;
    return runGoveeControlFn;
}

function getLambdaInvokeClient() {
    if (lambdaClient && InvokeCommandCtor) {
        return { lambdaClient, InvokeCommand: InvokeCommandCtor };
    }

    const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
    lambdaClient = new LambdaClient({
        region: EXTERNAL_LAMBDA_REGION,
    });
    InvokeCommandCtor = InvokeCommand;

    return { lambdaClient, InvokeCommand: InvokeCommandCtor };
}

async function runExternalCall({
    callExternal,
    shouldInvokeExternal = true,
    hex,
    force = false,
    externalEventType = 'set_color',
}) {
    if (!shouldInvokeExternal) {
        return false;
    }

    if (!force && !normalizeBoolean(callExternal)) {
        return false;
    }

    const payload = {
        event: externalEventType,
        preventOverride: false,
        debug: false,
    };
    if (externalEventType === 'set_color') {
        payload.hex = normalizeHex(hex);
    }

    if (EXTERNAL_CALL_TARGET === 'lambda') {
        if (!EXTERNAL_LAMBDA_FUNCTION_NAME) {
            throw new Error(
                'EXTERNAL_LAMBDA_FUNCTION_NAME (or EXTERNAL_LAMBDA_FUNCTION_ARN) is required when EXTERNAL_CALL_TARGET=lambda.',
            );
        }

        const { lambdaClient: client, InvokeCommand } = getLambdaInvokeClient();
        const command = new InvokeCommand({
            FunctionName: EXTERNAL_LAMBDA_FUNCTION_NAME,
            InvocationType: EXTERNAL_LAMBDA_INVOCATION_TYPE,
            Payload: Buffer.from(JSON.stringify(payload)),
        });

        const response = await client.send(command);
        if (response.FunctionError) {
            throw new Error(`External lambda invocation failed with FunctionError: ${response.FunctionError}`);
        }

        return true;
    }

    if (EXTERNAL_CALL_TARGET !== 'local') {
        throw new Error(`Invalid EXTERNAL_CALL_TARGET value: ${EXTERNAL_CALL_TARGET}. Expected "local" or "lambda".`);
    }

    const runGoveeControl = getRunGoveeControl();
    await runGoveeControl(payload);
    return true;
}

function normalizeBoolean(value) {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'string') {
        return ['true', '1', 'yes', 'y'].includes(value.toLowerCase());
    }
    if (typeof value === 'number') {
        return value !== 0;
    }
    return false;
}

function normalizeHex(hex) {
    if (typeof hex !== 'string') {
        throw new Error(`Expected hex string, got ${typeof hex}`);
    }

    const normalized = hex.trim().replace(/^#/, '').toUpperCase();
    if (!/^[0-9A-F]{6}$/.test(normalized)) {
        throw new Error(`Invalid hex value: ${hex}`);
    }

    return normalized;
}

function calculateRetryInterval(gameDate) {
    if (!gameDate) {
        return 60;
    }

    const gameTimeMs = Date.parse(gameDate);
    if (Number.isNaN(gameTimeMs)) {
        return 60;
    }

    const nowMs = Date.now();
    const secondsUntilGame = Math.floor((gameTimeMs - nowMs) / 1000);

    return Math.max(60, secondsUntilGame);
}

function isWithinPreGameWindow(gameDate, windowMinutes) {
    if (!gameDate) {
        return false;
    }

    const gameTimeMs = Date.parse(gameDate);
    if (Number.isNaN(gameTimeMs)) {
        return false;
    }

    const nowMs = Date.now();
    const windowStartMs = gameTimeMs - windowMinutes * 60 * 1000;

    return nowMs >= windowStartMs;
}

function isWithinPostGameWindow(gameDate, windowMinutes) {
    if (!gameDate) {
        return false;
    }

    const gameTimeMs = Date.parse(gameDate);
    if (Number.isNaN(gameTimeMs)) {
        return false;
    }

    const nowMs = Date.now();
    const windowEndMs = gameTimeMs + windowMinutes * 60 * 1000;

    return nowMs >= gameTimeMs && nowMs <= windowEndMs;
}

function extractGameEndTimeFromLiveFeed(feedLiveData) {
    const allPlays = feedLiveData?.liveData?.plays?.allPlays;
    if (Array.isArray(allPlays) && allPlays.length > 0) {
        for (let i = allPlays.length - 1; i >= 0; i -= 1) {
            const endTime = allPlays[i]?.about?.endTime;
            if (typeof endTime === 'string' && !Number.isNaN(Date.parse(endTime))) {
                return endTime;
            }
        }
    }

    return null;
}

function getTeamFinalOutcome(activeGame, teamId) {
    const away = activeGame?.teams?.away;
    const home = activeGame?.teams?.home;
    const numericTeamId = Number(teamId);

    if (!away?.team?.id || !home?.team?.id) {
        return { outcome: 'unknown', reason: 'missing_team_ids' };
    }

    const isAway = away.team.id === numericTeamId;
    const isHome = home.team.id === numericTeamId;
    if (!isAway && !isHome) {
        return { outcome: 'unknown', reason: 'team_not_in_game' };
    }

    const teamNode = isAway ? away : home;
    const oppNode = isAway ? home : away;

    if (typeof teamNode.isWinner === 'boolean') {
        return { outcome: teamNode.isWinner ? 'win' : 'loss', reason: 'isWinner' };
    }

    if (Number.isFinite(teamNode.score) && Number.isFinite(oppNode.score)) {
        if (teamNode.score > oppNode.score) {
            return { outcome: 'win', reason: 'score_compare' };
        }
        if (teamNode.score < oppNode.score) {
            return { outcome: 'loss', reason: 'score_compare' };
        }
    }

    return { outcome: 'unknown', reason: 'insufficient_score_data' };
}

/**
 * Converts a value (0-100) to a hex color:
 * 0 = red (#ff0000), 50 = white (#ffffff), 100 = green (#00ff00)
 * Blends smoothly between these.
 * @param {number} value - Number between 0 and 100 (can be decimal)
 * @returns {string} Hex color string (e.g. "#ff0000")
 */
function winProbToHex(value) {
    value = Math.max(0, Math.min(100, value));
    let r, g, b;

    if (value <= 50) {
        const t = value / 50;
        r = 255;
        g = Math.round(255 * t);
        b = Math.round(255 * t);
    } else {
        const t = (value - 50) / 50;
        r = Math.round(255 * (1 - t));
        g = 255;
        b = Math.round(255 * (1 - t));
    }

    return '#' + r.toString(16).padStart(2, '0') + g.toString(16).padStart(2, '0') + b.toString(16).padStart(2, '0');
}

async function getTeams() {
    const teamUrl = `https://statsapi.mlb.com/api/v1/teams?sportId=1`;

    const response = await axios.get(teamUrl);
    const teams = response.data.teams ?? [];

    const sortedTeams = teams.sort((a, b) => a.name.localeCompare(b.name));

    sortedTeams.forEach((team) => {
        console.log(`${team?.name} - ${team?.id}`);
    });

    return sortedTeams;
}

async function resolveGameFromSchedule(teamId) {
    const scheduleUrl = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&teamId=${teamId}`;
    const schedRes = await axios.get(scheduleUrl);
    const dates = schedRes.data.dates;

    if (!dates.length) {
        console.log(`No games found for team ${teamId}.`);
        return null;
    }

    const game = dates[0].games.find((g) => g.status.abstractGameState === 'Live');
    if (!game) {
        console.log(`No active game for team ${teamId}.`);
        return null;
    }

    return game;
}

async function getWinProbability(teamId, gamePkInput) {
    let gamePk = gamePkInput;
    let isAway;
    let teamName;
    const numericTeamId = Number(teamId);

    if (!gamePkInput) {
        const game = await resolveGameFromSchedule(teamId);
        if (!game) {
            return null;
        }

        gamePk = game.gamePk;
        isAway = game.teams.away.team.id === numericTeamId;
        teamName = isAway ? game.teams.away.team.name : game.teams.home.team.name;
    } else {
        const gameFeedUrl = `https://statsapi.mlb.com/api/v1.1/game/${gamePk}/feed/live`;
        const gameFeedRes = await axios.get(gameFeedUrl);
        const awayTeam = gameFeedRes.data?.gameData?.teams?.away;
        const homeTeam = gameFeedRes.data?.gameData?.teams?.home;

        if (!awayTeam?.id || !homeTeam?.id) {
            throw new Error(`Unable to resolve teams for gamePk ${gamePk}.`);
        }

        if (awayTeam.id === numericTeamId) {
            isAway = true;
            teamName = awayTeam.name;
        } else if (homeTeam.id === numericTeamId) {
            isAway = false;
            teamName = homeTeam.name;
        } else {
            console.log(`Team ${teamId} is not part of game ${gamePk}.`);
            return null;
        }
    }

    const ctxRes = await axios.get(`https://statsapi.mlb.com/api/v1/game/${gamePk}/contextMetrics`);
    const ctx = ctxRes.data.contextMetrics ?? ctxRes.data;

    const awayWP = ctx.awayTeamWinProbability ?? ctx.awayWinProbability;
    const homeWP = ctx.homeTeamWinProbability ?? ctx.homeWinProbability;

    if (typeof awayWP !== 'number' || typeof homeWP !== 'number') {
        console.error('Win probability fields not found:', Object.keys(ctx));
        return null;
    }

    const winPct = isAway ? awayWP : homeWP;
    const side = isAway ? 'away' : 'home';

    console.log(`Current win probability for ${teamName} (${side} team, ID ${teamId}): ${winPct.toFixed(2)}%`);

    const hex = winProbToHex(winPct.toFixed(2));

    return { teamId: Number(teamId), teamName, winPct, hex: normalizeHex(hex) };
}

async function getActiveGameStatus(teamId, callExternal) {
    const scheduleUrl = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&teamId=${teamId}`;
    const schedRes = await axios.get(scheduleUrl);
    const dates = schedRes.data.dates ?? [];

    if (!dates.length || !(dates[0].games ?? []).length) {
        console.log(`No games found for team ${teamId}.`);
        return null;
    }

    const activeGame = dates[0].games[0];
    const status = activeGame.status ?? {};
    let shouldInvokeExternal = false;
    let externalEventType;
    let gamePostStart = null;
    let gamePostEnd = null;

    const output = {
        gamePk: activeGame.gamePk,
        codedGameState: status.codedGameState,
        abstractGameState: status.abstractGameState,
        abstractGameCode: status.abstractGameCode,
        detailedState: status.detailedState,
        gameDate: activeGame.gameDate,
        externalCalled: false,
        withinWindow: false,
    };

    switch (status.abstractGameState) {
        case 'Preview':
            if (isWithinPreGameWindow(activeGame.gameDate, GAME_WINDOW_MINUTES)) {
                output.hex = '#FFFF00';
                output.withinWindow = true;
                output.shouldInvokeExternal = true;
                output.retryInterval = calculateRetryInterval(activeGame.gameDate);
                externalEventType = 'set_color';
                shouldInvokeExternal = true;
            } else {
                const gamePreStart = new Date(
                    Date.parse(activeGame.gameDate) - GAME_WINDOW_MINUTES * 60 * 1000,
                ).toISOString();
                output.retryInterval = calculateRetryInterval(gamePreStart);
            }

            break;

        case 'Live':
            const winProbability = await getWinProbability(teamId, activeGame.gamePk);
            output.winProbability = winProbability;
            output.hex = winProbability?.hex;
            output.withinWindow = true;
            output.retryInterval = 60;

            shouldInvokeExternal = true;
            break;

        case 'Final':
            try {
                const gameFeedUrl = `https://statsapi.mlb.com/api/v1.1/game/${activeGame.gamePk}/feed/live`;
                const gameFeedRes = await axios.get(gameFeedUrl);
                gamePostStart = extractGameEndTimeFromLiveFeed(gameFeedRes.data);
                if (gamePostStart && !Number.isNaN(Date.parse(gamePostStart))) {
                    gamePostEnd = new Date(Date.parse(gamePostStart) + GAME_WINDOW_MINUTES * 60 * 1000).toISOString();
                }
            } catch (err) {
                gamePostStart = null;
                gamePostEnd = null;
            }

            const { outcome } = getTeamFinalOutcome(activeGame, teamId);
            output.teamResult = outcome;

            if (output.teamResult === 'win' && isWithinPostGameWindow(gamePostStart, GAME_WINDOW_MINUTES)) {
                externalEventType = 'set_color';
                output.hex = '#003087';
                output.withinWindow = true;
                output.retryInterval = calculateRetryInterval(gamePostEnd);
            } else {
                externalEventType = 'turn_off';
            }

            shouldInvokeExternal = true;
            break;

        default:
            break;
    }

    output.externalCalled = await runExternalCall({
        callExternal,
        shouldInvokeExternal,
        hex: output.hex,
        externalEventType,
    });

    console.log(JSON.stringify(output, null, 2));
    return output;
}

async function testCallExternal() {
    const hex = '#0000FF';
    console.log('Testing external call with hex #0000FF');
    await runExternalCall({ callExternal: true, hex, force: true });
    return { hex: normalizeHex(hex), externalCalled: true };
}

const EVENT_HANDLERS = {
    get_teams: {
        requiresTeam: false,
        run: async () => await getTeams(),
    },
    get_win_probability: {
        requiresTeam: true,
        run: async (eventOpts) => {
            try {
                const winProbability = await getWinProbability(eventOpts.team, eventOpts.gamePk);
                if (!winProbability) {
                    return {
                        externalCalled: false,
                    };
                }
                const shouldInvokeExternal = Boolean(winProbability?.hex);
                const externalCalled = await runExternalCall({
                    callExternal: eventOpts.callExternal,
                    shouldInvokeExternal,
                    hex: winProbability?.hex,
                    externalEventType: 'set_color',
                });
                return {
                    ...winProbability,
                    externalCalled,
                };
            } catch (err) {
                if (err.response && err.response.status === 404) {
                    throw new Error('No contextMetrics data available yet for this game.');
                }
                throw new Error(`Error fetching data: ${err.message}`);
            }
        },
    },
    get_active_game: {
        requiresTeam: true,
        run: async (eventOpts) => {
            try {
                return await getActiveGameStatus(eventOpts.team, eventOpts.callExternal);
            } catch (err) {
                throw new Error(`Error fetching data: ${err.message}`);
            }
        },
    },
    test_call_external: {
        requiresTeam: false,
        run: async () => {
            try {
                return await testCallExternal();
            } catch (err) {
                throw new Error(`Error running external call test: ${err.message}`);
            }
        },
    },
};

async function runEvent(eventType, opts = {}) {
    const selected = EVENT_HANDLERS[eventType];
    if (!selected) {
        throw new Error(`Unsupported event: ${eventType}`);
    }

    if (selected.requiresTeam && !opts.team) {
        throw new Error("Missing '--team' parameter.");
    }

    return await selected.run(opts);
}

async function handler(lambdaEvent = {}) {
    const eventType = String(lambdaEvent.event || lambdaEvent.eventType || '').toLowerCase();
    if (!eventType) {
        return {
            statusCode: 400,
            body: JSON.stringify({ error: 'Missing event/eventType in lambda payload.' }),
        };
    }

    const opts = {
        team: lambdaEvent.team,
        callExternal: normalizeBoolean(lambdaEvent.callExternal),
        gamePk: lambdaEvent.gamePk,
    };

    try {
        const result = await runEvent(eventType, opts);
        return {
            statusCode: 200,
            team: lambdaEvent.team,
            retryInterval: result?.retryInterval ?? 60,
            body: JSON.stringify({
                ok: true,
                event: eventType,
                result,
            }),
        };
    } catch (err) {
        return {
            statusCode: 500,
            body: JSON.stringify({
                ok: false,
                event: eventType,
                error: err.message,
            }),
        };
    }
}

program
    .requiredOption('-e, --event <type>', 'event: get_teams, get_win_probability, get_active_game, test_call_external')
    .option('--team <team_id>', 'team: Required for get_win_probability and get_active_game.')
    .option(
        '--gamePk <game_pk>',
        'gamePk: Optional for get_win_probability. If omitted, script finds live game by team.',
    )
    .option('--callExternal', 'callExternal: true to run external action for eligible events.')
    .action((opts) => {
        const ev = opts.event.toLowerCase();
        runEvent(ev, {
            team: opts.team,
            gamePk: opts.gamePk,
            callExternal: normalizeBoolean(opts.callExternal),
        }).catch((err) => {
            console.error('Error:', err.message);
            process.exit(1);
        });
    });

if (require.main === module) {
    program.parse();
}

module.exports = {
    runEvent,
    handler,
};
