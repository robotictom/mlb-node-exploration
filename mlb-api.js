#!/usr/bin/env node

/**
 * mlb-api.js
 *
 * Usage (CLI):
 *   node mlb-api.js --event get_teams // display list of MLB teams w/ their API teamId
 *   node mlb-api.js --event get_winprobability --team <teamId> // get current win probability for team
 *   node mlb-api.js --event get_winprobability --team <teamId> --callExternal // get current win probability and call external script to control govee light (uses EXTERNAL_CALL_PATH if defined in .env)
 *
 */

require('dotenv').config({ path: __dirname + `/.env` });

const axios = require('axios');
const { program } = require('commander');
const { spawnSync } = require('child_process');

const EXTERNAL_CALL_PATH = process.env.EXTERNAL_CALL_PATH || './../govee-node-lambda/goveeControl.js';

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
}

async function getWinProbability(teamId, callExternal) {
    const scheduleUrl = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&teamId=${teamId}`;

    const schedRes = await axios.get(scheduleUrl);
    const dates = schedRes.data.dates;

    if (!dates.length) {
        console.log(`No games found for team ${teamId}.`);
        return;
    }

    const game = dates[0].games.find((g) => g.status.abstractGameState === 'Live');
    if (!game) {
        console.log(`No active game for team ${teamId}.`);
        return;
    }

    const gamePk = game.gamePk;
    const isAway = game.teams.away.team.id === Number(teamId);

    const ctxRes = await axios.get(`https://statsapi.mlb.com/api/v1/game/${gamePk}/contextMetrics`);
    const ctx = ctxRes.data.contextMetrics ?? ctxRes.data;

    const awayWP = ctx.awayTeamWinProbability ?? ctx.awayWinProbability;
    const homeWP = ctx.homeTeamWinProbability ?? ctx.homeWinProbability;

    if (typeof awayWP !== 'number' || typeof homeWP !== 'number') {
        console.error('Win probability fields not found:', Object.keys(ctx));
        return;
    }

    const winPct = isAway ? awayWP : homeWP;
    const side = isAway ? 'away' : 'home';
    const teamName = isAway ? game.teams.away.team.name : game.teams.home.team.name;

    console.log(`Current win probability for ${teamName} (${side} team, ID ${teamId}): ${winPct.toFixed(2)}%`);

    if (callExternal) {
        let hex = winProbToHex(winPct.toFixed(2));

        const result = spawnSync(process.execPath, [EXTERNAL_CALL_PATH, '--event', 'set_color', '--hex', hex], {
            stdio: 'inherit',
        });

        if (result.error) {
            console.error('Failed to run goveeControl.js:', result.error);
            process.exit(1);
        }
    }
}

async function handleEvent(eventType, opts) {
    switch (eventType) {
        case 'get_teams':
            await getTeams();
            break;

        case 'get_winprobability':
            if (!opts.team) {
                throw new Error("Missing '--team' parameter.");
            }

            try {
                await getWinProbability(opts.team, opts.callExternal);
            } catch (err) {
                if (err.response && err.response.status === 404) {
                    console.error('No contextMetrics data available yet for this game.');
                } else {
                    console.error('Error fetching data:', err.message);
                }
                process.exit(1);
            }
            break;
    }
}

program
    .requiredOption('-e, --event <type>', 'event: get_teams, get_winprobability')
    .option('--team <team_id>', 'team: Required in order to fetch win probability.')
    .option('--callExternal', 'callExternal:  true call external script.')
    .action((opts) => {
        const ev = opts.event.toLowerCase();
        handleEvent(ev, {
            team: opts.team,
            callExternal: opts.callExternal,
        }).catch((err) => {
            console.error('Error:', err.message);
            process.exit(1);
        });
    });

if (require.main === module) {
    program.parse();
}
