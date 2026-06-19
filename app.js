(function () {
    const canvas = document.getElementById('gameCanvas');
    const ctx = canvas.getContext('2d');
    const joinButton = document.getElementById('joinButton');
    const rulesButton = document.getElementById('rulesButton');
    const disconnectButton = document.getElementById('disconnectButton');
    const rulesDialog = document.getElementById('rulesDialog');
    const nicknameInput = document.getElementById('nickname');
    const pauseButton = document.getElementById('pauseButton');
    const restartButton = document.getElementById('restartButton');
    const statusText = document.getElementById('statusText');
    const subStatusText = document.getElementById('subStatusText');
    const playersPanel = document.getElementById('playersPanel');
    const turnText = document.getElementById('turnText');
    const phaseText = document.getElementById('phaseText');
    const roomIdText = document.getElementById('roomId');
    const overlay = document.getElementById('boardOverlay');
    const overlayTitle = document.getElementById('overlayTitle');
    const overlayText = document.getElementById('overlayText');

    const app = {
        config: null,
        socket: null,
        clientId: null,
        room: null,
        playerSlot: null,
        localState: { stones: [] },
        joined: false,
        dragging: false,
        aimPointer: null,
        lastFrameTs: 0,
        accumulator: 0,
        simulationRunning: false,
        simulationStartTimer: null,
        simulationReplay: null,
        simulationPausedElapsed: 0,
        simulationServerStartAtMs: 0,
        pendingResolution: null,
        message: ''
    };

    function socketIsOpen() {
        return app.socket && app.socket.readyState === WebSocket.OPEN;
    }

    function resetUiToMenu(message) {
        app.clientId = null;
        app.room = null;
        app.playerSlot = null;
        app.localState = { stones: [] };
        app.joined = false;
        app.dragging = false;
        app.aimPointer = null;
        app.accumulator = 0;
        app.simulationRunning = false;
        app.simulationReplay = null;
        app.simulationPausedElapsed = 0;
        app.simulationServerStartAtMs = 0;
        app.pendingResolution = null;
        clearPendingSimulationStart();

        joinButton.disabled = false;
        nicknameInput.disabled = false;
        pauseButton.disabled = true;
        restartButton.disabled = true;

        updatePanels();
        setStatus(message || 'Disconnected.', 'Enter a nickname to join the lobby.');
        setOverlay('Ready to play?', 'Enter a nickname and wait for another player to join.', true);
    }

    function setStatus(main, secondary) {
        statusText.textContent = main;
        subStatusText.textContent = secondary || '';
    }

    function setOverlay(title, text, visible) {
        overlayTitle.textContent = title;
        overlayText.textContent = text;
        overlay.classList.toggle('hidden', !visible);
    }

    function clearPendingSimulationStart() {
        if (app.simulationStartTimer !== null) {
            window.clearTimeout(app.simulationStartTimer);
            app.simulationStartTimer = null;
        }
    }

    function clearSimulationReplay() {
        app.simulationReplay = null;
        app.simulationPausedElapsed = 0;
        app.simulationServerStartAtMs = 0;
        app.pendingResolution = null;
    }

    function finalizeResolution(pending) {
        app.room = pending.room;
        if (pending.type === 'turnChanged') {
            clearSimulationReplay();
            syncLocalStateFromRoom(app.room);
            app.simulationRunning = false;
            setStatus('Next turn started.', pending.message);
            setOverlay('Aim Carefully', pending.message, false);
            updatePanels();
            return;
        }

        if (pending.type === 'gameOver') {
            clearSimulationReplay();
            syncLocalStateFromRoom(app.room);
            app.simulationRunning = false;
            setStatus('Match finished.', pending.message);
            setOverlay('Game Over', buildWinnerText(), true);
            updatePanels();
        }
    }

    function applyPendingResolution() {
        if (!app.pendingResolution) {
            return;
        }

        const pending = app.pendingResolution;
        app.pendingResolution = null;
        finalizeResolution(pending);
    }

    function maxStonePositionDelta(stateA, stateB) {
        if (!stateA || !stateB) {
            return null;
        }

        const otherById = new Map();
        stateB.stones.forEach((stone) => {
            otherById.set(stone.id, stone);
        });

        let maxDelta = 0;

        stateA.stones.forEach((stone) => {
            const other = otherById.get(stone.id);
            if (!other) {
                maxDelta = Number.POSITIVE_INFINITY;
                return;
            }

            const dx = stone.x - other.x;
            const dy = stone.y - other.y;
            const delta = Math.sqrt((dx * dx) + (dy * dy));
            maxDelta = Math.max(maxDelta, delta);
        });

        if (stateA.stones.length !== stateB.stones.length) {
            return Number.POSITIVE_INFINITY;
        }

        return maxDelta;
    }

    function scalePoint(clientX, clientY) {
        const rect = canvas.getBoundingClientRect();
        return {
            x: ((clientX - rect.left) / rect.width) * canvas.width,
            y: ((clientY - rect.top) / rect.height) * canvas.height
        };
    }

    function connectSocket() {
        const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const socket = new WebSocket(scheme + '://' + window.location.host + '/ws/');
        app.socket = socket;

        socket.addEventListener('message', (event) => {
            const payload = JSON.parse(event.data);
            handleMessage(payload);
        });

        socket.addEventListener('close', () => {
            resetUiToMenu('Connection closed.');
        });
    }

    function fetchConfig() {
        return fetch('/curling-duel/config/game-config.json')
            .then((response) => response.json())
            .then((config) => {
                app.config = config;
            });
    }

    function currentPlayer() {
        if (!app.room || app.playerSlot === null) {
            return null;
        }

        return app.room.players[app.playerSlot] || null;
    }

    function canShoot() {
        if (!app.room || app.playerSlot === null) {
            return false;
        }

        if (app.room.phase !== 'aiming') {
            return false;
        }

        if (app.room.turn !== app.playerSlot) {
            return false;
        }

        return app.room.shotsTaken[app.playerSlot] < app.config.stonesPerPlayer;
    }

    function activeLaunchStone() {
        if (!canShoot()) {
            return null;
        }

        const shotIndex = app.room.shotsTaken[app.playerSlot];
        const stone = CurlingRules.createStone(app.playerSlot, shotIndex, app.config);
        return stone;
    }

    function renderBoard() {
        if (!app.config) {
            requestAnimationFrame(renderBoard);
            return;
        }

        const now = performance.now();

        if (app.lastFrameTs === 0) {
            app.lastFrameTs = now;
        }

        const delta = now - app.lastFrameTs;
        app.lastFrameTs = now;

        if (app.simulationRunning && app.room && app.room.phase === 'simulating' && app.simulationReplay) {
            const elapsed = Math.max(0, Date.now() - app.simulationServerStartAtMs);
            const frameIndex = Math.min(
                app.simulationReplay.frames.length - 1,
                Math.floor(elapsed / app.config.tickMs)
            );

            app.localState = CurlingRules.cloneState(app.simulationReplay.frames[frameIndex]);

            if (frameIndex >= app.simulationReplay.frames.length - 1) {
                app.simulationRunning = false;
                app.localState = CurlingRules.cloneState(app.simulationReplay.frames[app.simulationReplay.frames.length - 1]);
                applyPendingResolution();
            }
        }

        drawScene();
        requestAnimationFrame(renderBoard);
    }

    function drawTarget() {
        const target = app.config.target;
        const ringColors = ['rgba(216, 95, 67, 0.26)', 'rgba(255, 248, 234, 0.65)', 'rgba(45, 104, 196, 0.35)'];

        ctx.save();

        for (let i = 0; i < target.ringRadii.length; i += 1) {
            ctx.beginPath();
            ctx.fillStyle = ringColors[i] || ringColors[ringColors.length - 1];
            ctx.arc(target.x, target.y, target.ringRadii[i], 0, Math.PI * 2);
            ctx.fill();
        }

        ctx.strokeStyle = 'rgba(23, 37, 52, 0.25)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(target.x, target.y, target.radius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
    }

    function drawArenaDetails() {
        ctx.save();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
        ctx.fillRect(64, 64, canvas.width - 128, canvas.height - 128);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
        ctx.lineWidth = 6;
        ctx.strokeRect(32, 32, canvas.width - 64, canvas.height - 64);
        ctx.strokeStyle = 'rgba(35, 55, 72, 0.14)';
        ctx.lineWidth = 2;

        app.config.launchZones.forEach((zone, index) => {
            ctx.beginPath();
            ctx.arc(zone.x, zone.y, app.config.stoneRadius + 18, 0, Math.PI * 2);
            ctx.stroke();
            ctx.fillStyle = index === 0 ? 'rgba(232, 93, 117, 0.1)' : 'rgba(77, 163, 255, 0.1)';
            ctx.fill();
        });

        ctx.restore();
    }

    function drawStone(stone, alpha) {
        ctx.save();
        ctx.globalAlpha = alpha || 1;
        ctx.beginPath();
        ctx.fillStyle = stone.color;
        ctx.arc(stone.x, stone.y, stone.radius, 0, Math.PI * 2);
        ctx.fill();

        ctx.beginPath();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
        ctx.arc(stone.x - 6, stone.y - 6, stone.radius * 0.45, 0, Math.PI * 2);
        ctx.fill();

        ctx.beginPath();
        ctx.strokeStyle = 'rgba(16, 25, 35, 0.2)';
        ctx.lineWidth = 2;
        ctx.arc(stone.x, stone.y, stone.radius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
    }

    function drawAimLine(stone) {
        if (!app.dragging || !app.aimPointer || !stone) {
            return;
        }

        const dx = app.aimPointer.x - stone.x;
        const dy = app.aimPointer.y - stone.y;
        const clamped = CurlingRules.clampShotVector({ x: dx, y: dy }, app.config);
        const scale = app.config.velocityScale === 0 ? 0 : 1 / app.config.velocityScale;
        const endX = stone.x + (clamped.x * scale);
        const endY = stone.y + (clamped.y * scale);
        const angle = Math.atan2(endY - stone.y, endX - stone.x);
        const headLength = 20;

        ctx.save();
        ctx.strokeStyle = 'rgba(28, 39, 55, 0.85)';
        ctx.fillStyle = 'rgba(28, 39, 55, 0.85)';
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(stone.x, stone.y);
        ctx.lineTo(endX, endY);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(endX, endY);
        ctx.lineTo(
            endX - (headLength * Math.cos(angle - (Math.PI / 7))),
            endY - (headLength * Math.sin(angle - (Math.PI / 7)))
        );
        ctx.lineTo(
            endX - (headLength * Math.cos(angle + (Math.PI / 7))),
            endY - (headLength * Math.sin(angle + (Math.PI / 7)))
        );
        ctx.closePath();
        ctx.fill();

        ctx.beginPath();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.arc(stone.x, stone.y, 6, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
    }

    function drawScene() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        const gradient = ctx.createLinearGradient(0, 0, 0, canvas.height);
        gradient.addColorStop(0, '#f4fbff');
        gradient.addColorStop(0.48, '#e3f0fa');
        gradient.addColorStop(1, '#cadceb');
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        drawArenaDetails();
        drawTarget();

        app.localState.stones.forEach((stone) => {
            drawStone(stone, 1);
        });

        const launchStone = activeLaunchStone();
        if (launchStone) {
            drawStone(launchStone, 0.85);
            drawAimLine(launchStone);
        }

        if (app.room && app.room.phase === 'paused') {
            ctx.save();
            ctx.fillStyle = 'rgba(15, 21, 29, 0.2)';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = '#17212c';
            ctx.font = '700 44px Georgia';
            ctx.textAlign = 'center';
            ctx.fillText('Game Paused', canvas.width / 2, canvas.height / 2);
            ctx.restore();
        }
    }

    function syncLocalStateFromRoom(room) {
        app.localState = {
            stones: room.state.stones.map((stone) => ({ ...stone }))
        };
        app.accumulator = 0;
    }

    function syncLocalStateFromSerialized(state) {
        app.localState = {
            stones: state.stones.map((stone) => ({ ...stone }))
        };
        app.accumulator = 0;
    }

    function deserializeReplayFrames(frames) {
        return frames.map((frame) => CurlingRules.cloneState(frame));
    }

    function updatePanels() {
        if (!app.room) {
            roomIdText.textContent = 'Not connected';
            turnText.textContent = 'Waiting';
            phaseText.textContent = 'Menu';
            playersPanel.innerHTML = '';
            pauseButton.disabled = true;
            restartButton.disabled = true;
            return;
        }

        roomIdText.textContent = app.room.roomId;
        phaseText.textContent = app.room.phase;
        turnText.textContent = app.room.players[app.room.turn] ? app.room.players[app.room.turn].name : 'Waiting';
        pauseButton.disabled = !app.joined || app.room.phase === 'finished';
        restartButton.disabled = !app.joined;

        playersPanel.innerHTML = '';

        app.room.players.forEach((player, index) => {
            const row = document.createElement('div');
            row.className = 'player-row';

            const dot = document.createElement('div');
            dot.className = 'player-dot';
            dot.style.background = CurlingRules.PLAYER_COLORS[index];

            const meta = document.createElement('div');
            meta.className = 'player-meta';
            const stonesLeft = app.config.stonesPerPlayer - app.room.shotsTaken[index];
            meta.innerHTML = '<strong>' + player.name + '</strong><span>Stones left: ' + stonesLeft + '</span>';

            const badge = document.createElement('div');
            let badgeText = '';

            if (app.room.turn === index && app.room.phase === 'aiming') {
                badgeText = 'Turn';
            } else if (app.playerSlot === index) {
                badgeText = 'You';
            } else {
                badgeText = 'Ready';
            }

            badge.textContent = badgeText;
            row.appendChild(dot);
            row.appendChild(meta);
            row.appendChild(badge);
            playersPanel.appendChild(row);
        });
    }

    function handleMessage(payload) {
        switch (payload.type) {
            case 'connected':
                setStatus('Socket connected.', 'Enter a nickname to join the lobby.');
                break;
            case 'welcome':
                app.clientId = payload.clientId;
                break;
            case 'waiting':
                setStatus('Waiting for another player.', payload.message);
                setOverlay('Lobby', payload.message, true);
                break;
            case 'matchReady':
                app.room = payload.room;
                app.playerSlot = app.room.players.findIndex((player) => player.id === app.clientId);
                clearSimulationReplay();
                syncLocalStateFromRoom(app.room);
                app.simulationRunning = false;
                setStatus('Match ready.', payload.message);
                setOverlay('Match Ready', payload.message, false);
                updatePanels();
                break;
            case 'shotAccepted':
                app.room = payload.room;
                clearPendingSimulationStart();
                syncLocalStateFromSerialized(payload.initialState);

                if (!app.localState.stones.some((stone) => stone.id === payload.shotStoneId)) {
                    const shotIndex = app.room.shotsTaken[payload.by] - 1;
                    const launchStone = CurlingRules.createStone(payload.by, shotIndex, app.config);
                    launchStone.vx = payload.velocity.x;
                    launchStone.vy = payload.velocity.y;
                    app.localState.stones.push(launchStone);
                }

                app.simulationReplay = {
                    frames: deserializeReplayFrames(payload.replayFrames || [app.localState]),
                    durationMs: payload.simulatedMs,
                    startAtMs: 0
                };
                app.simulationPausedElapsed = 0;
                app.simulationServerStartAtMs = 0;
                app.simulationRunning = false;
                app.socket.send(JSON.stringify({
                    type: 'shotReady',
                    shotId: payload.shotId
                }));
                setStatus('Stone launched.', payload.message);
                setOverlay('Simulation', 'Synchronizing both players before the shot starts.', false);
                updatePanels();
                break;
            case 'shotStart':
                app.room = payload.room;
                clearPendingSimulationStart();
                app.simulationServerStartAtMs = payload.shotStartAtMs;
                app.simulationStartTimer = window.setTimeout(() => {
                    app.simulationRunning = true;
                    app.simulationStartTimer = null;
                    app.lastFrameTs = performance.now();
                    if (app.simulationReplay) {
                        app.simulationReplay.startAtMs = app.lastFrameTs;
                    }
                    app.accumulator = 0;
                }, Math.max(0, app.simulationServerStartAtMs - Date.now()));
                setOverlay('Simulation', 'Wait until every stone fully stops.', false);
                updatePanels();
                break;
            case 'turnChanged':
                clearPendingSimulationStart();
                if (app.simulationReplay && app.room) {
                    const localReferenceState = app.simulationRunning
                        ? app.simulationReplay.frames[app.simulationReplay.frames.length - 1]
                        : app.localState;
                    const desync = maxStonePositionDelta(localReferenceState, payload.room.state);
                    if (desync !== null && desync > 0.5) {
                        console.warn('Curling Duel replay/server desync before turnChanged:', {
                            maxDelta: desync,
                            localReferenceState: localReferenceState,
                            serverState: payload.room.state
                        });
                    }
                    app.pendingResolution = payload;
                    if (app.simulationRunning) {
                        break;
                    }

                    applyPendingResolution();
                    break;
                }

                app.room = payload.room;
                clearSimulationReplay();
                syncLocalStateFromRoom(app.room);
                app.simulationRunning = false;
                setStatus('Next turn started.', payload.message);
                setOverlay('Aim Carefully', payload.message, false);
                updatePanels();
                break;
            case 'paused':
                app.room = payload.room;
                clearPendingSimulationStart();
                if (app.simulationRunning && app.simulationReplay) {
                    app.simulationPausedElapsed = Math.max(0, Date.now() - app.simulationServerStartAtMs);
                }
                app.simulationRunning = false;
                setStatus('Game paused.', payload.message);
                setOverlay('Paused', payload.message, true);
                updatePanels();
                break;
            case 'resumed':
                app.room = payload.room;
                clearPendingSimulationStart();
                app.simulationRunning = app.room.phase === 'simulating' && !!app.simulationReplay;
                if (app.simulationRunning) {
                    app.lastFrameTs = performance.now();
                    app.simulationReplay.startAtMs = app.lastFrameTs;
                    app.simulationServerStartAtMs = Date.now() - app.simulationPausedElapsed;
                }
                setStatus('Game resumed.', payload.message);
                setOverlay('Back In Play', payload.message, false);
                updatePanels();
                break;
            case 'restartRequested':
                app.room = payload.room;
                setStatus('Restart requested.', payload.message);
                setOverlay('Restart Vote', 'Both players must request restart to begin a new match.', true);
                updatePanels();
                break;
            case 'restartConfirmed':
                app.room = payload.room;
                clearPendingSimulationStart();
                clearSimulationReplay();
                syncLocalStateFromRoom(app.room);
                app.simulationRunning = false;
                setStatus('New match started.', payload.message);
                setOverlay('Fresh Match', payload.message, false);
                updatePanels();
                break;
            case 'gameOver':
                clearPendingSimulationStart();
                if (app.simulationReplay && app.room) {
                    const localReferenceState = app.simulationRunning
                        ? app.simulationReplay.frames[app.simulationReplay.frames.length - 1]
                        : app.localState;
                    const desync = maxStonePositionDelta(localReferenceState, payload.room.state);
                    if (desync !== null && desync > 0.5) {
                        console.warn('Curling Duel replay/server desync before gameOver:', {
                            maxDelta: desync,
                            localReferenceState: localReferenceState,
                            serverState: payload.room.state
                        });
                    }
                    app.pendingResolution = payload;
                    if (app.simulationRunning) {
                        break;
                    }

                    applyPendingResolution();
                    break;
                }

                app.room = payload.room;
                clearSimulationReplay();
                syncLocalStateFromRoom(app.room);
                app.simulationRunning = false;
                setStatus('Match finished.', payload.message);
                setOverlay('Game Over', buildWinnerText(), true);
                updatePanels();
                break;
            case 'opponentLeft':
                clearPendingSimulationStart();
                clearSimulationReplay();
                setStatus('Opponent disconnected.', payload.message);
                setOverlay('Opponent Left', payload.message, true);
                app.simulationRunning = false;
                pauseButton.disabled = true;
                restartButton.disabled = true;
                break;
            case 'errorMessage':
                if (/nickname/i.test(payload.message || '')) {
                    joinButton.disabled = false;
                    nicknameInput.disabled = false;
                    app.joined = false;
                }
                setStatus('Action rejected.', payload.message);
                break;
            default:
                break;
        }
    }

    function buildWinnerText() {
        if (!app.room || !app.room.score) {
            return 'The match is over.';
        }

        const winner = app.room.score.winner;

        if (winner === null) {
            return 'Draw. Both players finished with nearly identical distance.';
        }

        const distance = app.room.score.distances[winner];
        return app.room.players[winner].name + ' wins with the closest stone (' + distance.toFixed(1) + ' px).';
    }

    function submitJoin() {
        const name = nicknameInput.value.trim();

        if (!name) {
            setStatus('Nickname required.', 'Enter a nickname before joining the lobby.');
            return;
        }

        if (!socketIsOpen()) {
            connectSocket();

            const retryJoin = () => {
                if (!socketIsOpen()) {
                    setStatus('Connecting...', 'Please press Enter Lobby again in a moment.');
                    return;
                }

                submitJoin();
            };

            window.setTimeout(retryJoin, 250);
            setStatus('Reconnecting...', 'Opening a new socket connection.');
            return;
        }

        app.socket.send(JSON.stringify({
            type: 'join',
            name: name
        }));

        app.joined = true;
        joinButton.disabled = true;
        nicknameInput.disabled = true;
    }

    function shootCurrentStone() {
        if (!app.dragging || !app.aimPointer || !canShoot()) {
            return;
        }

        const launchStone = activeLaunchStone();
        const vector = {
            x: app.aimPointer.x - launchStone.x,
            y: app.aimPointer.y - launchStone.y
        };

        const clamped = CurlingRules.clampShotVector(vector, app.config);

        if (clamped.dragMagnitude < 12) {
            app.dragging = false;
            app.aimPointer = null;
            return;
        }

        app.socket.send(JSON.stringify({
            type: 'shoot',
            vector: {
                x: vector.x,
                y: vector.y
            }
        }));

        app.dragging = false;
        app.aimPointer = null;
    }

    canvas.addEventListener('mousedown', (event) => {
        const stone = activeLaunchStone();

        if (!stone) {
            return;
        }

        const point = scalePoint(event.clientX, event.clientY);
        const dx = point.x - stone.x;
        const dy = point.y - stone.y;
        const dist = Math.sqrt((dx * dx) + (dy * dy));

        if (dist <= stone.radius + 10) {
            app.dragging = true;
            app.aimPointer = point;
        }
    });

    canvas.addEventListener('mousemove', (event) => {
        if (!app.dragging) {
            return;
        }

        app.aimPointer = scalePoint(event.clientX, event.clientY);
    });

    window.addEventListener('mouseup', () => {
        if (!app.dragging) {
            return;
        }

        shootCurrentStone();
    });

    canvas.addEventListener('mouseleave', () => {
        if (!app.dragging) {
            return;
        }

        app.aimPointer = null;
    });

    joinButton.addEventListener('click', submitJoin);
    rulesButton.addEventListener('click', () => rulesDialog.showModal());
    disconnectButton.addEventListener('click', () => {
        if (socketIsOpen()) {
            app.socket.close();
            return;
        }

        resetUiToMenu('Disconnected.');
    });
    pauseButton.addEventListener('click', () => {
        if (app.socket && app.joined) {
            app.socket.send(JSON.stringify({ type: 'pauseToggle' }));
        }
    });
    restartButton.addEventListener('click', () => {
        if (app.socket && app.joined) {
            app.socket.send(JSON.stringify({ type: 'requestRestart' }));
        }
    });

    fetchConfig()
        .then(() => {
            connectSocket();
            renderBoard();
        })
        .catch(() => {
            setStatus('Failed to load config.', 'Check /curling-duel/config/game-config.json.');
            setOverlay('Config Error', 'The external JSON config could not be loaded.', true);
        });
}());
