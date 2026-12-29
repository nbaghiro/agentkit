import { build } from "esbuild";
import { chromium, type BrowserType } from "playwright";
import { expect, onTestFinished } from "vitest";
import type { serveApp } from "./sdk-channels.ts";

export async function openPage(engine: BrowserType = chromium) {
    const browser = await engine.launch();
    const errors: Error[] = [];
    onTestFinished(async () => {
        await browser.close();
        expect(errors).toEqual([]);
    });
    const context = await browser.newContext();
    context.setDefaultTimeout(8000);
    context.on("page", (page) => page.on("pageerror", (error) => errors.push(error)));
    return context.newPage();
}

type App = Awaited<ReturnType<typeof serveApp>>;

export async function mountReact(app: App, path: string, source: string) {
    const bundle = await build({
        stdin: {
            resolveDir: import.meta.dirname,
            contents: `
                import {createElement} from "react";
                import {createRoot} from "react-dom/client";
                const root=createRoot(document.querySelector("main"));
                ${source}
            `,
        },
        platform: "browser",
        bundle: true,
        write: false,
        jsx: "automatic",
        conditions: ["agentkit-source"],
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    app.mount(
        "/client.js",
        async () =>
            new Response(bundle.outputFiles[0]!.text, {
                headers: { "content-type": "text/javascript" },
            }),
    );
    app.mount(
        path,
        async () =>
            new Response(`<!doctype html><main></main><script src="/client.js"></script>`, {
                headers: { "content-type": "text/html" },
            }),
    );
}

export async function openChat(
    app: App,
    options: {
        url?: string;
        engine?: BrowserType;
        thread?: string;
        headers?: Record<string, string>;
        connect?: boolean;
    } = {},
) {
    const { engine, connect, url = "/chat", ...props } = options;
    await mountReact(
        app,
        "/editor",
        `
                import {Chat} from "@agentkit/sdk/react";
                function Connection({answer,pending}) {
                    return createElement("button",{
                        disabled: pending,
                        onClick: async () => {
                            const response = await fetch("/connect",{method:"POST"});
                            if (!response.ok) throw Error("Connection failed");
                            answer("answer");
                        }
                    }, "Connect calendar");
                }
                const props=${JSON.stringify({ url, ...props })};
                if (${!!connect}) props.widgets={connection:Connection};
                root.render(createElement(Chat,props));
    `,
    );
    const page = await openPage(engine);
    await page.goto(app.url + "/editor");
    const input = page.getByRole("textbox", { name: "Message", exact: true });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const send = async (text: string) => {
        await input.fill(text);
        await button("Send").click();
    };
    const idle = () => page.locator("[data-status=\"idle\"]").waitFor();
    return { page, send, input, button, idle };
}
