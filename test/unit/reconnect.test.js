"use strict";

/*
 * Reconnect logic unit tests for the ioBroker.miio Controller.
 *
 * Runs with plain node, no npm install required:
 *     node test/unit/reconnect.test.js
 *
 * require("miio-lite") is replaced with a fake module (see the Module._load
 * hook below). The tests run against the committed build: ../../build/lib/miio.js.
 */

const assert = require("assert");
const EventEmitter = require("events");
const Module = require("module");

const DEVICE_ID = "111111";
const DEVICE_ID_2 = "222222";
const SUPPORTED_MODEL = "philips.light.bulb";
const UNSUPPORTED_MODEL = "unknown.model.v1";
const TEST_IP = "192.168.1.10";
const TEST_TOKEN = "0123456789abcdef0123456789abcdef";
const TEST_TOKEN_2 = "fedcba9876543210fedcba9876543210";

/* ------------------------------------------------------------------ */
/* Fake miio-lite Device                                              */
/* ------------------------------------------------------------------ */

class FakeMiioDevice extends EventEmitter {
    constructor(options) {
        super();
        this.id = "miio:" + options.id;
        this.management = {
            model: options.model,
            address: options.address,
            token: options.token,
        };
        this.calls = [];
        this.destroyed = false;
        this.definedProperties = [];
        this.pollingDurations = [];
    }

    updatePollDuration(ms) {
        this.pollingDurations.push(ms);
    }

    defineProperty(name) {
        this.definedProperties.push(name);
    }

    call(command, params) {
        this.calls.push({ command: command, params: params });
        return Promise.resolve("ok");
    }

    checkOk(result) {
        return result;
    }

    destroy() {
        if (this.destroyed) {
            return;
        }
        this.destroyed = true;
        this.emit("thing:destroyed");
    }
}

const fakeMiioLite = {
    device: function () {
        throw new Error("fake miio-lite device() is not configured");
    },
    browse: function () {
        const browser = new EventEmitter();
        browser.stop = function () {};
        return browser;
    },
};

// build/lib/miio.js requires "miio-lite" at load time.
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "miio-lite") {
        return fakeMiioLite;
    }
    return originalLoad.call(this, request, parent, isMain);
};

const miioLib = require("../../build/lib/miio.js");
const Controller = miioLib.Controller;

// The stub is only needed while the module tree is loaded.
Module._load = originalLoad;

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

function flush() {
    return new Promise(function (resolve) {
        setImmediate(resolve);
    });
}

function recordEvents(controller) {
    const events = [];
    ["data", "info", "warning", "debug", "error"].forEach(function (name) {
        controller.on(name, function () {
            events.push({ name: name, args: Array.prototype.slice.call(arguments) });
        });
    });
    return events;
}

function eventsNamed(events, name) {
    return events.filter(function (e) {
        return e.name === name;
    });
}

function dataEvents(events, state, val) {
    return events.filter(function (e) {
        return e.name === "data" && e.args[1] === state && e.args[2] === val;
    });
}

function messageTexts(events, name) {
    return eventsNamed(events, name).map(function (e) {
        const first = e.args[0];
        return first instanceof Error ? first.message : String(first);
    });
}

function createHarness(options) {
    options = options || {};
    const results = (options.results || []).slice();
    const harness = {
        attempts: [],
        devices: [],
        connect: null,
        controller: null,
    };

    harness.connect = options.connect || function (para) {
        const result = results.length ? results.shift() : "ok";
        if (result === "fail") {
            return Promise.reject(new Error("handshake timeout"));
        }
        const dev = new FakeMiioDevice({
            id: options.id || DEVICE_ID,
            model: options.model || SUPPORTED_MODEL,
            address: para.address,
            token: para.token,
        });
        harness.devices.push(dev);
        return Promise.resolve(dev);
    };

    // Stands for miio.device(), which is the default Controller deviceFactory.
    fakeMiioLite.device = function (para) {
        harness.attempts.push(para);
        return harness.connect(para, harness);
    };

    harness.controller = new Controller({
        devicesDefined: options.devicesDefined || [{
            ip: TEST_IP,
            token: TEST_TOKEN,
            name: "plug_kuhnia",
        }],
        reconnectInterval: options.reconnectInterval,
    });
    return harness;
}

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

const tests = [];
function test(name, fn) {
    tests.push({ name: name, fn: fn });
}

test("retries a configured device until the handshake succeeds", async function () {
    const h = createHarness({ results: ["fail", "fail", "ok"] });
    const controller = h.controller;
    const events = recordEvents(controller);

    await controller.listen();
    assert.strictEqual(h.attempts.length, 1, "one initial connection attempt");
    assert.deepStrictEqual(h.attempts[0], { address: TEST_IP, token: TEST_TOKEN });
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), []);
    assert.strictEqual(controller.pendingDevices.length, 1, "failed device stays pending");
    assert.strictEqual(dataEvents(events, "connected", true).length, 0);
    assert.strictEqual(messageTexts(events, "warning").length, 1, "one warning for a connection failure");

    await controller.reconnectDevices();
    assert.strictEqual(h.attempts.length, 2, "the retry loop reconnects a pending device");
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), []);
    assert.strictEqual(controller.pendingDevices.length, 1);

    await controller.reconnectDevices();
    assert.strictEqual(h.attempts.length, 3);
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), [DEVICE_ID]);
    assert.strictEqual(controller.pendingDevices.length, 0, "connected device is not retried anymore");
    assert.strictEqual(h.devices.length, 1);

    const connected = dataEvents(events, "connected", true);
    assert.strictEqual(connected.length, 1);
    assert.deepStrictEqual(connected[0].args, [DEVICE_ID, "connected", true]);
    assert.ok(
        messageTexts(events, "info").some(function (msg) {
            return msg.indexOf(TEST_IP + " added.") >= 0;
        }),
        "an info log is emitted for the reconnected device"
    );
    assert.deepStrictEqual(
        messageTexts(events, "debug").filter(function (msg) {
            return msg.indexOf("still can not be connected") >= 0;
        }).length,
        1,
        "repeated failures are logged on debug level only"
    );

    controller.stop();
});

test("re-creates a destroyed device and ignores stale thing:destroyed events", async function () {
    const h = createHarness({ results: ["ok", "ok"] });
    const controller = h.controller;
    const events = recordEvents(controller);

    await controller.listen();
    assert.strictEqual(h.devices.length, 1);
    const oldDevice = h.devices[0];
    assert.strictEqual(controller.deviceRegistered[DEVICE_ID].device.miioDevice, oldDevice);

    // The real miio-lite Device destroys itself after too many failed polls.
    oldDevice.destroy();

    assert.strictEqual(controller.deviceRegistered[DEVICE_ID], undefined, "destroyed device is unregistered");
    assert.strictEqual(controller.pendingDevices.length, 1, "destroyed device is scheduled for reconnect");
    assert.deepStrictEqual(Object.keys(eventsNamed(events, "warning")), []);
    const disconnected = dataEvents(events, "connected", false);
    assert.strictEqual(disconnected.length, 1);
    assert.deepStrictEqual(disconnected[0].args, [DEVICE_ID, "connected", false]);

    await controller.reconnectDevices();
    assert.strictEqual(h.devices.length, 2);
    const newDevice = h.devices[1];
    assert.notStrictEqual(newDevice, oldDevice);
    assert.strictEqual(controller.deviceRegistered[DEVICE_ID].device.miioDevice, newDevice);
    assert.strictEqual(controller.pendingDevices.length, 0);

    const connected = dataEvents(events, "connected", true);
    assert.strictEqual(connected.length, 2, "initial registration + reconnect");
    assert.deepStrictEqual(connected[1].args, [DEVICE_ID, "connected", true]);

    // A late event from the old instance must not remove the new registration.
    oldDevice.emit("thing:destroyed");
    assert.ok(controller.deviceRegistered[DEVICE_ID], "the new registration is kept");
    assert.strictEqual(dataEvents(events, "connected", false).length, 1, "no extra disconnected event");

    controller.stop();
});

test("warns once for an unsupported model and never retries it", async function () {
    const h = createHarness({ model: UNSUPPORTED_MODEL, results: ["ok", "ok", "ok"] });
    const controller = h.controller;
    const events = recordEvents(controller);

    await controller.listen();
    assert.strictEqual(h.attempts.length, 1);
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), []);
    assert.strictEqual(controller.pendingDevices.length, 0, "unsupported device is not pending");
    assert.strictEqual(
        messageTexts(events, "warning").filter(function (msg) {
            return msg.indexOf("is not supported for now") >= 0;
        }).length,
        1
    );

    await controller.reconnectDevices();
    await controller.reconnectDevices();
    assert.strictEqual(h.attempts.length, 1, "no more connection attempts");
    assert.strictEqual(
        messageTexts(events, "warning").filter(function (msg) {
            return msg.indexOf("is not supported for now") >= 0;
        }).length,
        1,
        "the unsupported warning is not repeated"
    );

    controller.stop();
});

test("does not duplicate registrations on parallel reconnect passes", async function () {
    const h = createHarness({ results: ["fail", "ok"] });
    const controller = h.controller;
    const events = recordEvents(controller);

    await controller.listen();
    assert.strictEqual(h.attempts.length, 1);

    await Promise.all([
        controller.reconnectDevices(),
        controller.reconnectDevices(),
        controller.reconnectDevices(),
    ]);
    assert.strictEqual(h.attempts.length, 2, "parallel passes share one connection attempt");
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), [DEVICE_ID]);
    assert.strictEqual(dataEvents(events, "connected", true).length, 1);
    assert.strictEqual(controller.pendingDevices.length, 0);

    await controller.reconnectDevices();
    assert.strictEqual(h.attempts.length, 2, "a registered device is not reconnected");
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), [DEVICE_ID]);

    // A second connection for the same device keeps the first registration.
    const duplicate = new FakeMiioDevice({
        id: DEVICE_ID,
        model: SUPPORTED_MODEL,
        address: TEST_IP,
        token: TEST_TOKEN,
    });
    const result = await controller.registerDevice(duplicate, true);
    assert.strictEqual(result, true);
    assert.strictEqual(controller.deviceRegistered[DEVICE_ID].device.miioDevice, h.devices[0]);
    assert.strictEqual(duplicate.destroyed, true, "the duplicate connection is closed");
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), [DEVICE_ID]);

    controller.stop();
});

test("stop() clears timers, destroys devices and ignores late connection attempts", async function () {
    const h = createHarness({ results: ["ok"] });
    const controller = h.controller;
    const events = recordEvents(controller);
    await controller.listen();
    assert.ok(controller.reconnectTimer, "the reconnect timer is scheduled");
    const device = h.devices[0];

    controller.stop();
    assert.strictEqual(controller.reconnectTimer, null);
    assert.strictEqual(controller.discoverTimer, null);
    assert.strictEqual(device.destroyed, true, "registered device is destroyed");
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), []);

    const emittedBefore = events.length;
    device.emit("thing:destroyed");
    await controller.reconnectDevices();
    await flush();
    assert.strictEqual(events.length, emittedBefore, "no events after stop");
    assert.strictEqual(h.attempts.length, 1, "no connection attempts after stop");

    // A connection attempt which finishes after stop() is dropped silently.
    let resolveFactory;
    const lateHarness = createHarness({
        connect: function () {
            return new Promise(function (resolve) {
                resolveFactory = resolve;
            });
        },
    });
    const lateController = lateHarness.controller;
    const lateEvents = recordEvents(lateController);
    const listenPromise = lateController.listen();
    await flush();
    assert.strictEqual(lateHarness.attempts.length, 1);

    lateController.stop();
    const lateDevice = new FakeMiioDevice({
        id: DEVICE_ID,
        model: SUPPORTED_MODEL,
        address: TEST_IP,
        token: TEST_TOKEN,
    });
    resolveFactory(lateDevice);
    await listenPromise;
    await flush();

    assert.strictEqual(lateDevice.destroyed, true, "the late device is destroyed");
    assert.deepStrictEqual(Object.keys(lateController.deviceRegistered), []);
    assert.strictEqual(lateEvents.length, 0, "the late attempt emits no events");
});

test("setState() after reconnect is sent to the new device instance", async function () {
    const h = createHarness({ results: ["ok", "ok"] });
    const controller = h.controller;
    const events = recordEvents(controller);

    await controller.listen();
    const oldDevice = h.devices[0];
    oldDevice.destroy();
    await controller.reconnectDevices();
    const newDevice = h.devices[1];
    assert.notStrictEqual(newDevice, oldDevice);

    await controller.setState(DEVICE_ID, "power", true);
    assert.strictEqual(oldDevice.calls.length, 0, "the destroyed device is not used");
    assert.deepStrictEqual(newDevice.calls, [{ command: "set_power", params: ["on"] }]);
    assert.strictEqual(dataEvents(events, "power", true).length, 1);

    controller.stop();
});

test("setState() for an unregistered device triggers an immediate reconnect", async function () {
    const h = createHarness({ results: ["fail", "ok"] });
    const controller = h.controller;
    const events = recordEvents(controller);

    await controller.listen();
    assert.strictEqual(h.attempts.length, 1);
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), []);

    await controller.setState(DEVICE_ID, "power", true);
    await flush();

    assert.strictEqual(h.attempts.length, 2, "setState() triggers a reconnect attempt");
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), [DEVICE_ID]);
    assert.ok(
        messageTexts(events, "warning").some(function (msg) {
            return msg.indexOf("set unregistered device state") >= 0;
        }),
        "the unregistered state write is logged"
    );

    controller.stop();
});

test("keeps only the devices which failed to connect pending", async function () {
    const h = createHarness({
        devicesDefined: [
            { ip: TEST_IP, token: TEST_TOKEN, name: "plug_kuhnia" },
            { ip: "192.168.1.11", token: TEST_TOKEN_2, name: "hall_light" },
        ],
        connect: function (para, harness) {
            if (para.token === TEST_TOKEN) {
                return Promise.reject(new Error("handshake timeout"));
            }
            const dev = new FakeMiioDevice({
                id: DEVICE_ID_2,
                model: SUPPORTED_MODEL,
                address: para.address,
                token: para.token,
            });
            harness.devices.push(dev);
            return Promise.resolve(dev);
        },
    });
    const controller = h.controller;
    const events = recordEvents(controller);

    await controller.listen();
    assert.strictEqual(h.attempts.length, 2, "both configured devices are tried");
    assert.deepStrictEqual(Object.keys(controller.deviceRegistered), [DEVICE_ID_2]);
    assert.strictEqual(controller.pendingDevices.length, 1);
    assert.strictEqual(controller.pendingDevices[0].token, TEST_TOKEN);
    assert.strictEqual(dataEvents(events, "connected", true).length, 1);

    await controller.reconnectDevices();
    assert.strictEqual(h.attempts.length, 3, "only the failed device is retried");
    assert.strictEqual(h.attempts[2].token, TEST_TOKEN);

    controller.stop();
});

test("reconnectInterval defaults to 60s and is clamped to at least 5s", function () {
    const byDefault = new Controller({ devicesDefined: [] });
    assert.strictEqual(byDefault.reconnectInterval, 60000);

    const tooSmall = new Controller({ devicesDefined: [], reconnectInterval: 1000 });
    assert.strictEqual(tooSmall.reconnectInterval, 5000);

    const custom = new Controller({ devicesDefined: [], reconnectInterval: 90000 });
    assert.strictEqual(custom.reconnectInterval, 90000);

    byDefault.stop();
    tooSmall.stop();
    custom.stop();
});

test("custom deviceFactory option is used instead of miio.device", async function () {
    const attempts = [];
    const controller = new Controller({
        devicesDefined: [{ ip: TEST_IP, token: TEST_TOKEN }],
        deviceFactory: function (para) {
            attempts.push(para);
            return Promise.reject(new Error("offline"));
        },
    });
    const events = recordEvents(controller);

    await controller.listen();
    assert.strictEqual(attempts.length, 1);
    assert.deepStrictEqual(attempts[0], { address: TEST_IP, token: TEST_TOKEN });
    assert.strictEqual(controller.pendingDevices.length, 1);
    assert.strictEqual(messageTexts(events, "warning").length, 1);

    controller.stop();
});

/* ------------------------------------------------------------------ */
/* Minimal runner                                                     */
/* ------------------------------------------------------------------ */

async function run() {
    let failed = 0;
    for (let i = 0; i < tests.length; i++) {
        const current = tests[i];
        try {
            await current.fn();
            console.log("ok " + (i + 1) + " - " + current.name);
        } catch (e) {
            failed++;
            console.error("not ok " + (i + 1) + " - " + current.name);
            console.error(e && e.stack ? e.stack : e);
        }
    }
    console.log("");
    console.log((tests.length - failed) + "/" + tests.length + " reconnect tests passed");
    if (failed > 0) {
        process.exitCode = 1;
    }
}

if (require.main === module) {
    run();
}
