const levels = [..."▁▂▃▄▅▆▇█"];
const oranges = [202, 208, 214];

const minWidth = 10;
const maxWidth = 48;
const frameTime = 80; // ms

const hideCursor = "\x1b[?25l";
const showCursor = "\x1b[?25h";
const clearLine = "\r\x1b[K";

const toMB = (bytes) => (bytes / 1e6).toFixed(1);

export const formatSize = (bytes) => `${toMB(bytes)} MB`;

export const formatTime = (seconds) => {
    seconds = Math.round(seconds);
    const parts = [ Math.floor(seconds / 60) % 60, seconds % 60 ];
    const hours = Math.floor(seconds / 3600);
    if (hours) parts.unshift(hours);

    return parts.map((n, i) => i ? String(n).padStart(2, "0") : n).join(":");
}

const clamp = (n, min, max) => Math.min(Math.max(n, min), max);

// every file gets its own waveform, which stays the same between runs
const createWaveform = (seed) => {
    let hash = 7;
    for (const char of seed) {
        hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    }

    return Array.from({ length: maxWidth }, () => {
        hash = (Math.imul(hash, 1664525) + 1013904223) >>> 0;
        return 1 + (hash >>> 16) % 5;
    });
}

// `fraction` is undefined if the total size isn't known
export const renderWaveform = ({ waveform, width, fraction, time, color }) => {
    const filled = fraction === undefined ? 0 : Math.round(fraction * width);
    // without a known size, a small group of bars travels back and forth
    const traveler = (1 - Math.cos(time / 900)) / 2 * (width - 1);

    let result = "";
    for (let i = 0; i < width; i++) {
        const active = fraction === undefined ? Math.abs(i - traveler) < 3 : i < filled;
        const bounce = active ? Math.sin(time / 130 + i * 0.9) * 2 : 0;
        const level = levels[clamp(Math.round(waveform[i] + bounce), 0, levels.length - 1)];

        if (color) {
            const shade = active ? oranges[Math.floor(i / width * oranges.length)] : 240;
            result += `\x1b[38;5;${shade}m${level}`;
        } else {
            result += active ? level : levels[0];
        }
    }

    return color ? `${result}\x1b[0m` : result;
}

export const createProgress = (name, total, output = process.stderr) => {
    const state = { size: 0 };
    const noop = { add: () => {}, stop: () => {} };

    if (!output.isTTY || process.env.TERM === "dumb") return noop;

    const color = !process.env.NO_COLOR;
    const waveform = createWaveform(name);
    const start = Date.now();

    const draw = () => {
        const time = Date.now() - start;
        const speed = state.size / (time / 1000 || 1);

        // the total is an estimate, so never claim to be done too early
        const fraction = total ? Math.min(state.size / total, 0.99) : undefined;

        // each stat has a fixed amount of space, so that the waveform
        // doesn't change its width when they do
        const stats = [];
        if (fraction !== undefined) {
            stats.push([ 3, `${Math.floor(fraction * 100)}%` ]);
            stats.push([ 15, `${toMB(state.size)}/${formatSize(total)}` ]);
        } else {
            stats.push([ 9, formatSize(state.size) ]);
        }

        const isSpeedKnown = time > 1000 && state.size;
        stats.push([ 9, isSpeedKnown ? `${formatSize(speed)}/s` : "" ]);

        if (fraction !== undefined) {
            const timeLeft = Math.max(total - state.size, 0) / speed;
            stats.push([ 10, isSpeedKnown ? `${formatTime(timeLeft)} left` : "" ]);
        }

        // the line must never wrap, or else it can't be redrawn. drop the
        // least important stats first if the terminal is too narrow
        const columns = (output.columns || 80) - 1;
        const room = () => columns - stats.reduce((sum, [ size, text ]) => sum + Math.max(size, text.length) + 2, 0);
        while (stats.length > 1 && room() < minWidth) stats.pop();

        const width = clamp(room(), 0, maxWidth);
        const bar = renderWaveform({ waveform, width, fraction, time, color });
        const text = stats.map(([ size, text ]) => `  ${text.padStart(size)}`).join("");
        output.write(`${clearLine}${bar}${text}`);
    }

    output.write(`${hideCursor}♪ ${name}\n`);
    draw();
    const timer = setInterval(draw, frameTime);

    return {
        add: (bytes) => { state.size += bytes },
        stop: () => {
            clearInterval(timer);
            output.write(`${clearLine}${showCursor}`);
        }
    }
}
