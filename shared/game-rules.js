(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.CurlingRules = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    const PLAYER_COLORS = ['#e85d75', '#4da3ff'];

    function cloneStone(stone) {
        return {
            id: stone.id,
            owner: stone.owner,
            color: stone.color,
            x: stone.x,
            y: stone.y,
            vx: stone.vx,
            vy: stone.vy,
            radius: stone.radius
        };
    }

    function cloneState(state) {
        return {
            stones: state.stones.map(cloneStone)
        };
    }

    function distance(ax, ay, bx, by) {
        const dx = ax - bx;
        const dy = ay - by;
        return Math.sqrt((dx * dx) + (dy * dy));
    }

    function getStoneId(playerIndex, shotIndex) {
        return 'p' + playerIndex + '-s' + shotIndex;
    }

    function createStone(playerIndex, shotIndex, config) {
        const zone = config.launchZones[playerIndex];

        return {
            id: getStoneId(playerIndex, shotIndex),
            owner: playerIndex,
            color: PLAYER_COLORS[playerIndex],
            x: zone.x,
            y: zone.y,
            vx: 0,
            vy: 0,
            radius: config.stoneRadius
        };
    }

    function normalizeVector(dx, dy) {
        const magnitude = Math.sqrt((dx * dx) + (dy * dy));

        if (magnitude === 0) {
            return { x: 0, y: 0, magnitude: 0 };
        }

        return {
            x: dx / magnitude,
            y: dy / magnitude,
            magnitude: magnitude
        };
    }

    function clampShotVector(vector, config) {
        const normalized = normalizeVector(vector.x, vector.y);
        const dragMagnitude = Math.min(normalized.magnitude, config.maxDragDistance);
        const speed = dragMagnitude * config.velocityScale;

        return {
            x: -normalized.x * speed,
            y: -normalized.y * speed,
            dragMagnitude: dragMagnitude
        };
    }

    function prepareShotState(state, playerIndex, shotIndex, vector, config) {
        const nextState = cloneState(state);
        const launchStone = createStone(playerIndex, shotIndex, config);
        const velocity = clampShotVector(vector, config);

        launchStone.vx = velocity.x;
        launchStone.vy = velocity.y;
        nextState.stones.push(launchStone);

        return {
            state: nextState,
            shotStoneId: launchStone.id,
            velocity: {
                x: velocity.x,
                y: velocity.y
            }
        };
    }

    function applyFriction(stone, dt, config) {
        stone.vx *= Math.pow(config.frictionPerSecond, dt);
        stone.vy *= Math.pow(config.frictionPerSecond, dt);

        const speed = Math.sqrt((stone.vx * stone.vx) + (stone.vy * stone.vy));

        if (speed < config.minSpeed) {
            stone.vx = 0;
            stone.vy = 0;
        }
    }

    function resolveWallCollision(stone, config) {
        if (stone.x - stone.radius < 0) {
            stone.x = stone.radius;
            stone.vx = Math.abs(stone.vx) * config.wallBounce;
        }

        if (stone.x + stone.radius > config.arenaWidth) {
            stone.x = config.arenaWidth - stone.radius;
            stone.vx = -Math.abs(stone.vx) * config.wallBounce;
        }

        if (stone.y - stone.radius < 0) {
            stone.y = stone.radius;
            stone.vy = Math.abs(stone.vy) * config.wallBounce;
        }

        if (stone.y + stone.radius > config.arenaHeight) {
            stone.y = config.arenaHeight - stone.radius;
            stone.vy = -Math.abs(stone.vy) * config.wallBounce;
        }
    }

    function resolveStoneCollision(a, b) {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt((dx * dx) + (dy * dy));
        const minDist = a.radius + b.radius;

        if (dist === 0 || dist >= minDist) {
            return;
        }

        const nx = dx / dist;
        const ny = dy / dist;
        const overlap = minDist - dist;
        const correction = overlap / 2;

        a.x -= nx * correction;
        a.y -= ny * correction;
        b.x += nx * correction;
        b.y += ny * correction;

        const tx = -ny;
        const ty = nx;

        const aNormal = (a.vx * nx) + (a.vy * ny);
        const bNormal = (b.vx * nx) + (b.vy * ny);
        const aTangent = (a.vx * tx) + (a.vy * ty);
        const bTangent = (b.vx * tx) + (b.vy * ty);

        a.vx = (bNormal * nx) + (aTangent * tx);
        a.vy = (bNormal * ny) + (aTangent * ty);
        b.vx = (aNormal * nx) + (bTangent * tx);
        b.vy = (aNormal * ny) + (bTangent * ty);
    }

    function stepState(state, config) {
        const dt = config.tickMs / 1000;

        state.stones.forEach((stone) => {
            stone.x += stone.vx * dt;
            stone.y += stone.vy * dt;
            resolveWallCollision(stone, config);
        });

        for (let i = 0; i < state.stones.length; i += 1) {
            for (let j = i + 1; j < state.stones.length; j += 1) {
                resolveStoneCollision(state.stones[i], state.stones[j]);
            }
        }

        state.stones.forEach((stone) => {
            applyFriction(stone, dt, config);
        });
    }

    function isStateStill(state) {
        return state.stones.every((stone) => stone.vx === 0 && stone.vy === 0);
    }

    function simulateUntilRest(baseState, config) {
        const state = cloneState(baseState);
        const maxSteps = Math.ceil((config.maxSimSeconds * 1000) / config.tickMs);
        let steps = 0;

        while (!isStateStill(state) && steps < maxSteps) {
            stepState(state, config);
            steps += 1;
        }

        state.stones.forEach((stone) => {
            if (Math.abs(stone.vx) < config.minSpeed) {
                stone.vx = 0;
            }

            if (Math.abs(stone.vy) < config.minSpeed) {
                stone.vy = 0;
            }
        });

        return {
            state: state,
            durationMs: Math.max(config.tickMs, steps * config.tickMs)
        };
    }

    function simulateWithFrames(baseState, config) {
        const state = cloneState(baseState);
        const frames = [cloneState(state)];
        const maxSteps = Math.ceil((config.maxSimSeconds * 1000) / config.tickMs);
        let steps = 0;

        while (!isStateStill(state) && steps < maxSteps) {
            stepState(state, config);
            frames.push(cloneState(state));
            steps += 1;
        }

        state.stones.forEach((stone) => {
            if (Math.abs(stone.vx) < config.minSpeed) {
                stone.vx = 0;
            }

            if (Math.abs(stone.vy) < config.minSpeed) {
                stone.vy = 0;
            }
        });

        frames[frames.length - 1] = cloneState(state);

        return {
            state: state,
            frames: frames,
            durationMs: Math.max(config.tickMs, steps * config.tickMs)
        };
    }

    function computeScoreSummary(state, config) {
        const distances = [null, null];

        state.stones.forEach((stone) => {
            const dist = distance(stone.x, stone.y, config.target.x, config.target.y);

            if (distances[stone.owner] === null || dist < distances[stone.owner]) {
                distances[stone.owner] = dist;
            }
        });

        let winner = null;

        if (distances[0] !== null && distances[1] !== null) {
            if (Math.abs(distances[0] - distances[1]) < 0.5) {
                winner = null;
            } else {
                winner = distances[0] < distances[1] ? 0 : 1;
            }
        } else if (distances[0] !== null) {
            winner = 0;
        } else if (distances[1] !== null) {
            winner = 1;
        }

        return {
            winner: winner,
            distances: distances
        };
    }

    function serializeState(state) {
        return {
            stones: state.stones.map(cloneStone)
        };
    }

    return {
        PLAYER_COLORS: PLAYER_COLORS,
        cloneState: cloneState,
        clampShotVector: clampShotVector,
        prepareShotState: prepareShotState,
        stepState: stepState,
        simulateUntilRest: simulateUntilRest,
        simulateWithFrames: simulateWithFrames,
        isStateStill: isStateStill,
        computeScoreSummary: computeScoreSummary,
        serializeState: serializeState,
        createStone: createStone,
        getStoneId: getStoneId
    };
}));
