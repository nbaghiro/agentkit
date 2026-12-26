// The brand tokens the shared components read, as CSS custom properties (--ak-*).
export interface ChatTheme {
    color: {
        page: string;
        surface: string;
        sunken: string;
        ink: string;
        muted: string;
        line: string;
        lineStrong: string;
        accent: string;
        accentHover: string;
        onAccent: string;
        focus: string;
        personBubble: string;
        onPersonBubble: string;
        agentBubble: string;
        onAgentBubble: string;
        ok: string;
        warn: string;
        danger: string;
    };
    font: { body: string; display: string; mono: string; size: string };
    radius: { control: string; card: string; bubble: string; chip: string };
    shadow: { card: string; raised: string };
}

/** Any part of a theme. What it leaves out comes from `defaultTheme`. */
export type ChatThemeInput = { [K in keyof ChatTheme]?: Partial<ChatTheme[K]> };

export const defaultTheme: ChatTheme = {
    color: {
        page: "#F6F7F9",
        surface: "#FFFFFF",
        sunken: "#F1F3F5",
        ink: "#16181D",
        muted: "#5D6470",
        line: "#E3E6EA",
        lineStrong: "#C9CED6",
        accent: "#1F2430",
        accentHover: "#353C4B",
        onAccent: "#FFFFFF",
        focus: "#2F6FED",
        personBubble: "#1F2430",
        onPersonBubble: "#FFFFFF",
        agentBubble: "#EEF0F3",
        onAgentBubble: "#16181D",
        ok: "#2F6B4F",
        warn: "#8A5A12",
        danger: "#B3261E",
    },
    font: {
        body: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
        display: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
        mono: "ui-monospace, SFMono-Regular, Menlo, monospace",
        size: "15px",
    },
    radius: { control: "10px", card: "14px", bubble: "16px", chip: "999px" },
    shadow: { card: "0 1px 2px rgba(0, 0, 0, 0.05)", raised: "0 12px 32px rgba(0, 0, 0, 0.12)" },
};

const kebab = (key: string) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** The custom properties for a theme, over the defaults, such as `--ak-color-accent`. */
export function themeVariables(theme: ChatThemeInput = {}): Record<`--ak-${string}`, string> {
    const out: Record<`--ak-${string}`, string> = {};
    const groups = Object.keys(defaultTheme) as (keyof ChatTheme)[];
    for (const group of groups) {
        const values: Record<string, string> = { ...defaultTheme[group], ...theme[group] };
        for (const [key, value] of Object.entries(values)) {
            // A value can't end its declaration or open a rule.
            if (/[;{}<]/.test(value)) continue;
            out[`--ak-${group}-${kebab(key)}`] = value;
        }
    }
    return out;
}
