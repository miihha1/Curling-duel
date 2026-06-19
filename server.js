const fs = require('fs');
const WebSocket = require('ws');
const rules = require('/var/www/node21.webte.fei.stuba.sk/curling-duel/shared/game-rules.js');

const PORT = 3000;
const CONFIG_PATH = '/var/www/node21.webte.fei.stuba.sk/curling-duel/config/game-config.json';
const SHOT_START_DELAY_MS = 180;
const SHOT_READY_TIMEOUT_MS = 1200;

function loadConfig() {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const config = JSON.parse(raw);

    if (!config.arenaWidth || !config.arenaHeight || !config.stonesPerPlayer || !config.target) {
        throw new Error('Game config is missing required fields.');
    }

    return config;
}

const config = loadConfig();
const wss = new WebSocket.Server({ port: PORT });

let nextClientId = 1;
let nextRoomId = 1;
const waitingPlayers = [];
const rooms = new Map();

function send(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
    }
}

function broadcast(room, payload) {
    room.players.forEach((player) => {
        if (player && player.ws) {
            send(player.ws, payload);
        }
    });
}

function publicPlayer(player) {
    return {
        id: player.id,
        name: player.name,
        slot: player.slot,
        connected: player.connected
    };
}

function normalizeName(name) {
    return String(name || '').trim().toLowerCase();
}

function isNameTaken(name) {
    const normalizedName = normalizeName(name);

    if (!normalizedName) {
        return false;
    }

    if (waitingPlayers.some((player) => normalizeName(player.name) === normalizedName)) {
        return true;
    }

    for (const room of rooms.values()) {
        if (room.players.some((player) => player && normalizeName(player.name) === normalizedName)) {
            return true;
        }
    }

    return false;
}

function summarizeRoom(room) {
    return {
        roomId: room.id,
        phase: room.phase,
        turn: room.turn,
        players: room.players.map(publicPlayer),
        shotsTaken: room.shotsTaken.slice(),
        pauseBy: room.pauseBy,
        restartVotes: Array.from(room.restartVotes),
        score: room.score,
        state: rules.serializeState(room.state)
    };
}

function createRoom(firstPlayer, secondPlayer) {
    const room = {
        id: 'room-' + nextRoomId,
        players: [firstPlayer, secondPlayer],
        phase: 'aiming',
        turn: 0,
        shotsTaken: [0, 0],
        state: { stones: [] },
        pauseBy: null,
        restartVotes: new Set(),
        score: {
            winner: null,
            distances: [null, null]
        },
        resolutionTimer: null,
        shotReadyTimer: null,
        resolutionDeadline: null,
        resolutionRemainingMs: null,
        pendingResolution: null,
        pendingShotStart: null
    };

    nextRoomId += 1;

    room.players.forEach((player, index) => {
        player.roomId = room.id;
        player.slot = index;
        player.connected = true;
    });

    rooms.set(room.id, room);

    broadcast(room, {
        type: 'matchReady',
        config: config,
        room: summarizeRoom(room),
        message: 'Both players are connected. Player 1 starts.'
    });

    return room;
}

function tryMatchPlayers() {
    while (waitingPlayers.length >= 2) {
        const first = waitingPlayers.shift();
        const second = waitingPlayers.shift();

        if (!first || !second) {
            continue;
        }

        if (first.ws.readyState !== WebSocket.OPEN || second.ws.readyState !== WebSocket.OPEN) {
            continue;
        }

        createRoom(first, second);
    }
}

function queuePlayer(player) {
    waitingPlayers.push(player);

    send(player.ws, {
        type: 'waiting',
        queueSize: waitingPlayers.length,
        config: config,
        message: 'Waiting for the second player...'
    });

    tryMatchPlayers();
}

function getRoomForSocket(ws) {
    if (!ws.player || !ws.player.roomId) {
        return null;
    }

    return rooms.get(ws.player.roomId) || null;
}

function clearResolutionTimer(room) {
    if (room.resolutionTimer) {
        clearTimeout(room.resolutionTimer);
        room.resolutionTimer = null;
    }
}

function clearShotReadyTimer(room) {
    if (room.shotReadyTimer) {
        clearTimeout(room.shotReadyTimer);
        room.shotReadyTimer = null;
    }
}

function startSynchronizedShot(room) {
    if (!room.pendingShotStart) {
        return;
    }

    clearShotReadyTimer(room);

    const shotStartAtMs = Date.now() + SHOT_START_DELAY_MS;
    room.pendingShotStart.shotStartAtMs = shotStartAtMs;

    broadcast(room, {
        type: 'shotStart',
        shotId: room.pendingShotStart.shotId,
        shotStartAtMs: shotStartAtMs,
        room: summarizeRoom(room)
    });

    scheduleResolution(room, room.pendingShotStart.simulatedMs + SHOT_START_DELAY_MS);
}

function completeResolution(room) {
    room.resolutionTimer = null;
    room.resolutionDeadline = null;
    room.resolutionRemainingMs = null;
    room.pendingShotStart = null;
    clearShotReadyTimer(room);

    if (!room.pendingResolution) {
        return;
    }

    room.state = room.pendingResolution.finalState;
    room.pendingResolution = null;
    room.score = rules.computeScoreSummary(room.state, config);
    room.restartVotes.clear();

    const totalShots = room.shotsTaken[0] + room.shotsTaken[1];
    const maxShots = config.stonesPerPlayer * 2;

    if (totalShots >= maxShots) {
        room.phase = 'finished';

        broadcast(room, {
            type: 'gameOver',
            room: summarizeRoom(room),
            message: room.score.winner === null
                ? 'The game ended in a draw.'
                : room.players[room.score.winner].name + ' wins.'
        });

        return;
    }

    room.phase = 'aiming';
    room.turn = room.turn === 0 ? 1 : 0;

    broadcast(room, {
        type: 'turnChanged',
        room: summarizeRoom(room),
        message: room.players[room.turn].name + ' is now aiming.'
    });
}

function scheduleResolution(room, durationMs) {
    room.resolutionDeadline = Date.now() + durationMs;
    room.resolutionRemainingMs = durationMs;
    room.resolutionTimer = setTimeout(() => {
        completeResolution(room);
    }, durationMs);
}

function handleShoot(ws, payload) {
    const room = getRoomForSocket(ws);

    if (!room || room.phase !== 'aiming' || room.turn !== ws.player.slot) {
        send(ws, {
            type: 'errorMessage',
            message: 'You cannot shoot right now.'
        });
        return;
    }

    if (!payload || !payload.vector || typeof payload.vector.x !== 'number' || typeof payload.vector.y !== 'number') {
        send(ws, {
            type: 'errorMessage',
            message: 'Invalid shot vector.'
        });
        return;
    }

    const playerIndex = ws.player.slot;
    const baseState = rules.serializeState(room.state);

    if (room.shotsTaken[playerIndex] >= config.stonesPerPlayer) {
        send(ws, {
            type: 'errorMessage',
            message: 'All your stones are already used.'
        });
        return;
    }

    const shotIndex = room.shotsTaken[playerIndex];
    const prepared = rules.prepareShotState(room.state, playerIndex, shotIndex, payload.vector, config);
    const simulated = rules.simulateWithFrames(prepared.state, config);
    const shotId = room.id + '-shot-' + playerIndex + '-' + shotIndex + '-' + Date.now();

    room.phase = 'simulating';
    room.shotsTaken[playerIndex] += 1;
    room.pendingResolution = {
        finalState: simulated.state
    };
    room.score = rules.computeScoreSummary(simulated.state, config);
    room.restartVotes.clear();
    room.pendingShotStart = {
        shotId: shotId,
        readyPlayers: new Set(),
        simulatedMs: simulated.durationMs
    };

    broadcast(room, {
        type: 'shotAccepted',
        shotId: shotId,
        by: playerIndex,
        shotStoneId: prepared.shotStoneId,
        velocity: prepared.velocity,
        simulatedMs: simulated.durationMs,
        initialState: baseState,
        replayFrames: simulated.frames.map((frame) => rules.serializeState(frame)),
        room: summarizeRoom(room),
        message: room.players[playerIndex].name + ' launched a stone.'
    });

    clearShotReadyTimer(room);
    room.shotReadyTimer = setTimeout(() => {
        startSynchronizedShot(room);
    }, SHOT_READY_TIMEOUT_MS);
}

function handleShotReady(ws, payload) {
    const room = getRoomForSocket(ws);

    if (!room || !room.pendingShotStart || !payload || payload.shotId !== room.pendingShotStart.shotId) {
        return;
    }

    room.pendingShotStart.readyPlayers.add(ws.player.id);

    if (room.pendingShotStart.readyPlayers.size >= room.players.length) {
        startSynchronizedShot(room);
    }
}

function handlePauseToggle(ws) {
    const room = getRoomForSocket(ws);

    if (!room) {
        return;
    }

    if (room.phase === 'paused') {
        room.phase = room.pendingResolution ? 'simulating' : 'aiming';
        room.pauseBy = null;

        if (room.pendingResolution && room.resolutionRemainingMs) {
            scheduleResolution(room, room.resolutionRemainingMs);
        }

        broadcast(room, {
            type: 'resumed',
            room: summarizeRoom(room),
            message: ws.player.name + ' resumed the game.'
        });
        return;
    }

    if (room.phase !== 'aiming' && room.phase !== 'simulating') {
        return;
    }

    room.pauseBy = ws.player.slot;

    if (room.phase === 'simulating' && room.resolutionDeadline) {
        room.resolutionRemainingMs = Math.max(50, room.resolutionDeadline - Date.now());
        clearResolutionTimer(room);
    }

    room.phase = 'paused';

    broadcast(room, {
        type: 'paused',
        room: summarizeRoom(room),
        message: ws.player.name + ' paused the game.'
    });
}

function resetRoom(room, requestedBy) {
    clearResolutionTimer(room);
    clearShotReadyTimer(room);
    room.phase = 'aiming';
    room.turn = 0;
    room.shotsTaken = [0, 0];
    room.state = { stones: [] };
    room.pauseBy = null;
    room.restartVotes = new Set();
    room.score = {
        winner: null,
        distances: [null, null]
    };
    room.pendingResolution = null;
    room.resolutionRemainingMs = null;
    room.resolutionDeadline = null;
    room.pendingShotStart = null;

    broadcast(room, {
        type: 'restartConfirmed',
        room: summarizeRoom(room),
        message: requestedBy + ' restarted the match.'
    });
}

function handleRestartRequest(ws) {
    const room = getRoomForSocket(ws);

    if (!room) {
        return;
    }

    room.restartVotes.add(ws.player.slot);

    if (room.restartVotes.size === room.players.length) {
        resetRoom(room, ws.player.name);
        return;
    }

    broadcast(room, {
        type: 'restartRequested',
        room: summarizeRoom(room),
        requestedBy: ws.player.slot,
        message: ws.player.name + ' wants to restart the match.'
    });
}

function handleJoin(ws, payload) {
    if (ws.player) {
        send(ws, {
            type: 'errorMessage',
            message: 'You are already joined.'
        });
        return;
    }

    const name = String(payload && payload.name ? payload.name : '').trim().slice(0, 20);

    if (!name) {
        send(ws, {
            type: 'errorMessage',
            message: 'Please enter a nickname.'
        });
        return;
    }

    if (isNameTaken(name)) {
        send(ws, {
            type: 'errorMessage',
            message: 'This nickname is already in use. Please choose a different one.'
        });
        return;
    }

    const player = {
        id: 'client-' + nextClientId,
        ws: ws,
        name: name,
        slot: null,
        roomId: null,
        connected: true
    };

    nextClientId += 1;
    ws.player = player;

    send(ws, {
        type: 'welcome',
        clientId: player.id,
        config: config
    });

    queuePlayer(player);
}

function removeFromWaiting(player) {
    const index = waitingPlayers.indexOf(player);

    if (index >= 0) {
        waitingPlayers.splice(index, 1);
    }
}

function destroyRoom(roomId) {
    const room = rooms.get(roomId);

    if (!room) {
        return;
    }

    clearResolutionTimer(room);
    clearShotReadyTimer(room);
    rooms.delete(roomId);
}

function handleDisconnect(ws) {
    if (!ws.player) {
        return;
    }

    const player = ws.player;
    player.connected = false;
    removeFromWaiting(player);

    if (!player.roomId) {
        return;
    }

    const room = rooms.get(player.roomId);

    if (!room) {
        return;
    }

    const opponent = room.players.find((entry) => entry.id !== player.id);

    if (opponent) {
        send(opponent.ws, {
            type: 'opponentLeft',
            message: player.name + ' left the game. The match is over.'
        });
        opponent.roomId = null;
        opponent.slot = null;
    }

    destroyRoom(room.id);
}

function routeMessage(ws, raw) {
    let payload;

    try {
        payload = JSON.parse(raw.toString());
    } catch (error) {
        send(ws, {
            type: 'errorMessage',
            message: 'Invalid JSON payload.'
        });
        return;
    }

    switch (payload.type) {
        case 'join':
            handleJoin(ws, payload);
            break;
        case 'shoot':
            handleShoot(ws, payload);
            break;
        case 'pauseToggle':
            handlePauseToggle(ws);
            break;
        case 'requestRestart':
            handleRestartRequest(ws);
            break;
        case 'shotReady':
            handleShotReady(ws, payload);
            break;
        default:
            send(ws, {
                type: 'errorMessage',
                message: 'Unknown message type.'
            });
            break;
    }
}

wss.on('connection', (ws) => {
    send(ws, {
        type: 'connected',
        message: 'WebSocket connection established.'
    });

    ws.on('message', (message) => {
        routeMessage(ws, message);
    });

    ws.on('close', () => {
        handleDisconnect(ws);
    });

    ws.on('error', () => {
        handleDisconnect(ws);
    });
});

console.log('+---------------------------------------------------+');
console.log('|   Curling Duel WebSocket server running :3000    |');
console.log('+---------------------------------------------------+');
