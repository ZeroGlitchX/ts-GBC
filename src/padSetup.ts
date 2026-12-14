import { bind, bindings, ButtonTest, controls, labels, maskFor, padName, profileId, readInputs,
    type Bindings, type Control } from "./padBindings.js";
import type { BrowserGamepads } from "./gamepads.js";

interface Host {
    running(): boolean;
    suspend(): void;
    resume(): void;
    pads: BrowserGamepads;
}

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function text(node: Node, value: string) {
    if (node.textContent !== value) node.textContent = value;
}
function load(key: string) {
    try { return localStorage.getItem("gbc_" + key) ?? ""; }
    catch { return ""; }
}
function save(key: string, value: string) {
    try { localStorage.setItem("gbc_" + key, value); }
    catch { /* Remaps still work for this session. */ }
}

interface Report {
    pad: Gamepad;
    id: string;
    inputs: string[];
    pressed: string[];
}

export function setupGamepads(host: Host) {
    const dialog = element<HTMLDialogElement>("pad-dialog");
    const status = element("gamepad");
    const grid = element("bindings");
    const select = element<HTMLSelectElement>("pad-select");
    const testButton = element<HTMLButtonElement>("pad-test");
    const defaults = element<HTMLButtonElement>("pad-defaults");
    const help = element("pad-help");
    const results = element("test-results");
    const apply = element<HTMLButtonElement>("test-apply");
    const buttons = new Map<Control, HTMLButtonElement>();
    const profiles = new Map<string, Bindings>();
    const desired = [load("pad0")];
    const blocked = new Set<string>();
    let previous = new Map<string, string[]>();
    let active: Report | undefined;
    let capture: Control | undefined;
    let test: ButtonTest | undefined;
    let deviceList = "", lastStep = "", notice = "";
    let frame = 0, resumeAfter = false;
    const player = 0;
    const layout = element<HTMLSelectElement>("gamepad-layout");
    const swap = element<HTMLInputElement>("swap-primary");
    const { pads } = host;
    let mask = 0;

    function key(pad: Gamepad) {
        return "bindings_" + profileId(pad) + "|" + pads.layout + (pads.layout === "gameboy" && pads.swapPrimary ? "_swap" : "");
    }
    function profile(pad: Gamepad) {
        const id = key(pad);
        if (!profiles.has(id)) profiles.set(id, bindings(pad, load(id), pads.layout === "nes" || pads.swapPrimary));
        return profiles.get(id)!;
    }
    function store(map?: Bindings) {
        if (!active) return;
        const id = key(active.pad);
        if (map) profiles.set(id, map);
        else profiles.delete(id);
        save(id, map ? JSON.stringify(map) : "");
        capture = undefined;
    }

    function showTest(draft?: ButtonTest) {
        test = draft;
        capture = undefined;
        notice = lastStep = "";
        text(element("pad-heading"), test ? "Button test" : "Gamepad setup");
        element("pad-options").hidden = element("pad-actions").hidden = !!test;
        element("button-test").hidden = !test;
        grid.hidden = !!test || !active;
        if (test) {
            results.replaceChildren(...test.order.map(name => {
                const cell = document.createElement("div");
                cell.append(labels[name], document.createElement("small"));
                return cell;
            }));
            element("test-cancel").focus();
        } else if (dialog.open) testButton.focus();
    }

    function runTest(draft: ButtonTest, map: Bindings, inputs: string[]) {
        draft.sample(inputs);
        const step = draft.results.length;
        const state = [step, draft.conflict, draft.waiting].join();
        if (state === lastStep) return;
        lastStep = state;
        draft.order.forEach((_, i) => {
            const cell = results.children[i];
            if (i === step) cell.setAttribute("aria-current", "step");
            else cell.removeAttribute("aria-current");
            text(cell.lastChild!, i < step ? draft.results[i] || "Skip" : i === step ? "Press" : "—");
        });
        element<HTMLButtonElement>("test-back").disabled = !step;
        element("test-skip").hidden = !draft.current;
        apply.hidden = !!draft.current || draft.waiting;
        if (draft.waiting) text(help, "Release the controls to continue.");
        else if (draft.current) {
            const hint = draft.conflict || "Release between presses. Skip any missing control.";
            text(help, `${step + 1} of ${draft.order.length} · Press ${labels[draft.current]}. ${hint}`);
        } else {
            apply.disabled = !draft.mapping(map);
            text(help, apply.disabled ? "Use Back to fill in any skipped console controls. Shoulders are optional." :
                "Review your mapping. To use a shoulder button, assign it manually in setup.");
        }
    }

    function monitor(reports: Report[], message: string) {
        const list = JSON.stringify([player, desired, ...reports.map(r => r.id)]);
        if (list !== deviceList) {
            deviceList = list;
            select.replaceChildren(new Option("Automatic · last pad used", ""));
            for (const { pad, id } of reports) {
                const option = new Option(padName(pad) + " · " + (pad.mapping || "USB / raw") + " · " + (pad.index + 1), id);
                option.title = pad.id;
                select.add(option);
            }
            if (desired[player] && !reports.some(r => r.id === desired[player])) {
                select.add(new Option("Selected pad disconnected", desired[player]));
            }
            select.value = desired[player];
        }
        const pad = active?.pad;
        const inputs = active?.inputs ?? [];
        const name = element("pad-name");
        text(name, pad ? padName(pad) : "No controller detected");
        if (name.title !== (pad?.id ?? "")) name.title = pad?.id ?? "";
        text(element("pad-signal"), inputs.length ?
            inputs.map(code => (code[0] === "B" ? "Button " : "Axis ") + code.slice(1)).join(" + ") :
            pad ? "Waiting for input" : "No input");
        testButton.disabled = defaults.disabled = !pad;
        grid.hidden = !pad || !!test;
        element("layout-row").hidden = !pad;
        element("swap-row").hidden = !pad || pads.layout !== "gameboy";
        if (layout.value !== pads.layout) layout.value = pads.layout;
        if (swap.checked !== pads.swapPrimary) swap.checked = pads.swapPrimary;
        if (!pad) {
            text(help, message || notice || "Press a button on each controller to make it available here.");
            return;
        }
        const map = profile(pad);
        if (test) return runTest(test, map, inputs);
        if (capture && active?.pressed.length === 1) {
            bind(map, capture, active.pressed[0]);
            store(map);
        }
        text(help, capture ? `Press a control for ${labels[capture]}. Select the same slot again to cancel.` :
            notice || "Press a control to test it. Select a slot to reassign it. Changes are saved on this device.");
        for (const [name, button] of buttons) {

            button.classList.toggle("held", map[name].some(code => inputs.includes(code)));
            const selected = String(name === capture);
            if (button.getAttribute("aria-pressed") !== selected) button.setAttribute("aria-pressed", selected);
            text(button.lastChild!, name === capture ? "Press…" : map[name].join(" / ") || "Assign");
        }
    }

    function update() {
        cancelAnimationFrame(frame);

        let connected: Gamepad[] = [], message = "";
        try {
            if (!navigator.getGamepads) message = window.isSecureContext ? "This browser has no gamepad support." :
                "Use HTTPS, localhost or the offline build to access gamepads.";
            else connected = Array.from(navigator.getGamepads()).filter((pad): pad is Gamepad => !!pad?.connected);
        } catch { message = "Gamepad access is blocked by the browser."; }
        const counts = new Map<string, number>();
        const reports = connected.map(pad => {
            const profile = profileId(pad);
            const slot = (counts.get(profile) ?? 0) + 1;
            counts.set(profile, slot);
            // Identical devices can occupy different ports but share a mapping.
            const id = profile + "|" + slot;
            const inputs = readInputs(pad);
            const last = previous.get(id) ?? [];
            return { pad, id, inputs, pressed: inputs.filter(c => !last.includes(c)) };
        });
        previous = new Map(reports.map(r => [r.id, r.inputs]));
        const current = reports.find(r => r.id === active?.id);
        const selected = [desired[0] ? reports.find(r => r.id === desired[0]) :
            (!test && !capture && reports.find(r => r.pressed.length)) || current || reports[0]];
        const next = selected[player];
        if (next?.id !== active?.id || next?.pad.index !== active?.pad.index) {
            capture = undefined;
            if (test) {
                showTest();
                notice = "Controller disconnected. The test ended without saving.";
            }
            pads.sample();
            pads.select(next?.pad.index ?? null);
        }
        active = next;
        if (active?.pressed.length) notice = "";
        text(status, active ? padName(active.pad) : message ? "Unavailable" : "Not connected");
        if (dialog?.open) monitor(reports, message);
        const focused = document.hasFocus();
        const raw = active ? maskFor(profile(active.pad), active.inputs) : 0;
        if (active && !raw) blocked.delete(active.id);
        mask = focused && active && !dialog.open && !blocked.has(active.id) ? raw : 0;
        if (!host.running()) pads.poll();
        if (focused && (connected.length || dialog?.open)) frame = requestAnimationFrame(update);
    }

    function close() {
        if (test) showTest();
        capture = undefined;
        for (const id of previous.keys()) blocked.add(id);
        update();
        if (resumeAfter && document.hasFocus()) host.resume();
        resumeAfter = false;
    }

    function blur() {
        cancelAnimationFrame(frame);
        resumeAfter = false;
        if (test) showTest();
        capture = undefined;
        previous.clear();
        mask = 0;
        pads.release();
    }

    window.addEventListener("blur", blur);
    for (const event of ["focus", "gamepadconnected", "gamepaddisconnected"]) {
        window.addEventListener(event, update);
    }
    pads.readConfigured = () => mask;
    update();

    for (const name of controls) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.bind = name;
        button.append(labels[name], document.createElement("small"));
        button.onclick = () => {
            capture = capture === name ? undefined : name;
            update();
        };
        buttons.set(name, button);
        grid.append(button);
    }
    layout.onchange = () => {
        capture = undefined;
        pads.setLayout(layout.value === "nes" ? "nes" : "gameboy");
        update();
    };
    swap.onchange = () => {
        capture = undefined;
        pads.setSwapPrimary(swap.checked);
        update();
    };
    select.onchange = () => {

        desired[player] = select.value;
        save("pad" + player, desired[player]);
        capture = undefined;
        notice = "";
        update();
    };
    defaults.onclick = () => { store(); update(); };
    testButton.onclick = () => {
        if (!active) return;
        showTest(new ButtonTest(active.inputs));
        update();
    };
    element("test-back").onclick = () => { test?.back(); update(); };
    element("test-skip").onclick = () => { test?.skip(); update(); };
    element("test-cancel").onclick = () => { showTest(); update(); };
    apply.onclick = () => {
        const map = active && test?.mapping(profile(active.pad));
        if (!map) return;
        store(map);
        showTest();
        update();
    };
    element("pad-setup").onclick = () => {
        notice = "";
        resumeAfter = host.running();
        if (resumeAfter) host.suspend();
        dialog.showModal();
        update();
    };
    element("pad-done").onclick = () => dialog.close();
    dialog.onclose = close;
    dialog.onkeydown = event => event.stopPropagation();
    return () => active ? maskFor(profile(active.pad), active.inputs) : 0;
}
