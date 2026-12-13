"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : new P(function (resolve) { resolve(result.value); }).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
Object.defineProperty(exports, "__esModule", { value: true });
const events_1 = require("events");
const miio = require("miio-lite");
;
;
;
// Configured devices which are not connected are retried with this interval.
const DEFAULT_RECONNECT_INTERVAL = 60000;
const MIN_RECONNECT_INTERVAL = 5000;
class Controller extends events_1.EventEmitter {
    constructor(options) {
        super();
        // Devices which should be connected but are not registered yet.
        this.pendingDevices = [];
        this.reconnectTimer = null;
        this.discoverTimer = null;
        this.stopped = false;
        // Device keys with a connection attempt in progress.
        this.connecting = {};
        // Device keys which already reported a connection failure. Further failures are debug only.
        this.warnedDevices = {};
        // Device keys with an unsupported model. Such devices are never retried.
        this.unsupportedDevices = {};
        options = options || {};
        this.interval = options.interval || 5000;
        this.devicesDefined = options.devicesDefined || [];
        this.autoDiscover = options.autoDiscover || false;
        this.autoDiscoverTimeout = options.autoDiscoverTimeout || 30;
        this.reconnectInterval = options.reconnectInterval || DEFAULT_RECONNECT_INTERVAL;
        if (this.reconnectInterval < MIN_RECONNECT_INTERVAL) {
            this.reconnectInterval = MIN_RECONNECT_INTERVAL;
        }
        this.deviceFactory = options.deviceFactory || ((para) => miio.device(para));
        this.deviceRegistered = {};
    }
    /**
     * No events should reach the adapter after the controller was stopped.
     */
    emit(event, ...args) {
        if (this.stopped) {
            return false;
        }
        return super.emit(event, ...args);
    }
    discoverDevices(timeoutS) {
        this.browser = miio.browse({
            cacheTime: 1800
        });
        this.browser.on("available", (reg) => {
            if (this.stopped) {
                return;
            }
            if (!reg.token) {
                this.emit("info", reg.id + " token is hide");
                return;
            }
            if (!reg.id) {
                this.emit("info", "Cannot add device without Device ID");
                return;
            }
            miio.device(reg).then((dev) => {
                return this.registerDevice(dev, true);
            }).catch((e) => {
                if (!this.stopped) {
                    this.emit("warning", reg.id + " can not be connected." + e);
                }
            });
        });
        this.discoverTimer = setTimeout(() => {
            this.discoverTimer = null;
            if (this.stopped) {
                return;
            }
            this.emit("info", `discover stoped after ${timeoutS} seconds.`);
            this.browser.stop();
        }, timeoutS * 1000);
        if (typeof this.discoverTimer.unref === "function") {
            this.discoverTimer.unref();
        }
    }
    stop() {
        if (this.stopped) {
            return;
        }
        // From this point no events are emitted and no reconnects are scheduled.
        this.stopped = true;
        this.pendingDevices = [];
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.discoverTimer) {
            clearTimeout(this.discoverTimer);
            this.discoverTimer = null;
        }
        if (this.browser) {
            try {
                this.browser.stop();
            }
            catch (e) {
                // Browser is already stopped.
            }
            this.browser = undefined;
        }
        for (const id in this.deviceRegistered) {
            if (!this.deviceRegistered.hasOwnProperty(id)) {
                continue;
            }
            try {
                this.deviceRegistered[id].device.miioDevice.destroy();
            }
            catch (e) {
                // Device is already destroyed.
            }
        }
        this.deviceRegistered = {};
    }
    listen() {
        return __awaiter(this, void 0, void 0, function* () {
            // All user defined devices start as pending. They are retried until connected.
            this.pendingDevices = this.devicesDefined.map((dev) => this.cloneDeviceDefine(dev));
            yield this.reconnectDevices();
            this.emit("info", "All defined devices are created");
            // Discover devices
            if (this.autoDiscover) {
                this.emit("info", "Start auto discover");
                this.discoverDevices(this.autoDiscoverTimeout);
            }
            // Configured devices may be unreachable during startup. Keep retrying them.
            this.scheduleReconnect();
            return;
        });
    }
    /**
     * Try to connect all devices which are not registered yet.
     * Called by the retry timer, by listen() and when a state of an offline device is set.
     */
    reconnectDevices() {
        return __awaiter(this, void 0, void 0, function* () {
            if (this.stopped) {
                return;
            }
            const pending = this.pendingDevices.slice();
            for (let i = 0; i < pending.length; i++) {
                yield this.connectDevice(pending[i]);
            }
        });
    }
    setState(id, state, val) {
        return __awaiter(this, void 0, void 0, function* () {
            if (!this.deviceRegistered[id] || !this.deviceRegistered[id].device) {
                this.emit("warning", id + " set unregistered device state");
                // Someone wants to control an offline device. Try to reconnect it immediately.
                this.reconnectDevices().catch(() => {
                    // Connection errors are reported by the retry loop itself.
                });
                return;
            }
            const miioDev = this.deviceRegistered[id].device;
            const adapterState = miioDev.states[state];
            const miioCommand = miioDev.commands[state];
            if (!adapterState) {
                this.emit("warning", id + " set unsupported device state " + state);
                return;
            }
            const ret = yield miioDev.invokeCommand(miioCommand, val);
            if (ret !== false) {
                this.emit("data", id, state, val);
            }
        });
    }
    findBestMatchDevice(dev, vendor, type, version) {
        return __awaiter(this, void 0, void 0, function* () {
            const versionN = version.replace(/\d+$/, "");
            let DeviceClass;
            try {
                DeviceClass = yield Promise.resolve().then(() => require(`./Devices/VendorTypeVersion/${vendor}.${type}.${version}`));
                this.emit("info", `new ${vendor}.${type}.${version} device`);
            }
            catch (e) {
                try {
                    DeviceClass = yield Promise.resolve().then(() => require(`./Devices/VendorTypeVersion/${vendor}.${type}.${versionN}`));
                    this.emit("info", `new ${vendor}.${type}.${versionN} device`);
                }
                catch (e) {
                    try {
                        DeviceClass = yield Promise.resolve().then(() => require(`./Devices/VendorType/${vendor}.${type}`));
                        this.emit("info", `new ${vendor}.${type} device`);
                    }
                    catch (e) {
                        try {
                            DeviceClass = yield Promise.resolve().then(() => require(`./Devices/Type/${type}`));
                            this.emit("info", `new ${type} device`);
                        }
                        catch (e) {
                            this.emit("warning", e);
                            return null;
                        }
                    }
                }
            }
            return new DeviceClass.DeviceClass(dev);
        });
    }
    findDeviceDefineInfo(token) {
        for (let i = 0; i < this.devicesDefined.length; i++) {
            const dev = this.devicesDefined[i];
            if (dev.token == token) {
                return dev;
            }
        }
        return {};
    }
    cloneDeviceDefine(dev) {
        return {
            token: dev.token,
            ip: dev.ip,
            id: dev.id,
            name: dev.name,
            polling: dev.polling,
        };
    }
    deviceDefineKey(dev) {
        if (dev.token) {
            return "token:" + String(dev.token).toLowerCase();
        }
        if (dev.ip) {
            return "ip:" + dev.ip;
        }
        return "id:" + dev.id;
    }
    findPendingDeviceIndex(dev) {
        const token = dev.token ? String(dev.token).toLowerCase() : "";
        for (let i = 0; i < this.pendingDevices.length; i++) {
            const pending = this.pendingDevices[i];
            if (token) {
                const pendingToken = pending.token ? String(pending.token).toLowerCase() : "";
                if (pendingToken === token) {
                    return i;
                }
                continue;
            }
            if (dev.ip && pending.ip && (dev.ip === pending.ip)) {
                return i;
            }
        }
        return -1;
    }
    addPendingDevice(dev) {
        if (this.stopped || !dev) {
            return;
        }
        if (this.findPendingDeviceIndex(dev) >= 0) {
            return;
        }
        this.pendingDevices.push(this.cloneDeviceDefine(dev));
    }
    removePendingDevice(dev) {
        const idx = this.findPendingDeviceIndex(dev);
        if (idx >= 0) {
            this.pendingDevices.splice(idx, 1);
        }
    }
    isDeviceRegistered(dev) {
        if (dev.id) {
            const miioID = String(dev.id).replace(/^miio:/, "");
            if (this.deviceRegistered[miioID]) {
                return true;
            }
        }
        const token = dev.token ? String(dev.token).toLowerCase() : "";
        for (const id in this.deviceRegistered) {
            if (!this.deviceRegistered.hasOwnProperty(id)) {
                continue;
            }
            const configData = this.deviceRegistered[id].configData;
            if (token && configData.token && (String(configData.token).toLowerCase() === token)) {
                return true;
            }
            if (dev.ip && configData.ip && (configData.ip === dev.ip)) {
                return true;
            }
        }
        return false;
    }
    reportConnectFailure(dev, e) {
        if (this.stopped) {
            return;
        }
        const key = this.deviceDefineKey(dev);
        if (this.warnedDevices[key]) {
            this.emit("debug", dev.ip + " still can not be connected." + e);
            return;
        }
        this.warnedDevices[key] = true;
        this.emit("warning", dev.ip + " can not be connected." + e);
    }
    destroyDevice(dev) {
        if (!dev || (typeof dev.destroy !== "function")) {
            return;
        }
        try {
            dev.destroy();
        }
        catch (e) {
            // Device is already destroyed.
        }
    }
    connectDevice(dev) {
        return __awaiter(this, void 0, void 0, function* () {
            const key = this.deviceDefineKey(dev);
            if (this.stopped || this.connecting[key] || this.unsupportedDevices[key]) {
                return;
            }
            if (this.isDeviceRegistered(dev)) {
                this.removePendingDevice(dev);
                return;
            }
            this.connecting[key] = true;
            let miioDevice;
            try {
                miioDevice = yield this.deviceFactory({
                    address: dev.ip,
                    token: dev.token
                });
            }
            catch (e) {
                delete this.connecting[key];
                this.reportConnectFailure(dev, e);
                return;
            }
            if (this.stopped) {
                // Adapter is stopping. Drop the connection attempt silently.
                delete this.connecting[key];
                this.destroyDevice(miioDevice);
                return;
            }
            this.emit("info", dev.ip + " added.");
            try {
                const registered = yield this.registerDevice(miioDevice, false);
                if (!registered) {
                    // Model is not supported. Do not retry it again and again.
                    this.unsupportedDevices[key] = true;
                    this.removePendingDevice(dev);
                }
            }
            catch (e) {
                this.reportConnectFailure(dev, e);
            }
            finally {
                delete this.connecting[key];
            }
        });
    }
    scheduleReconnect() {
        if (this.stopped || this.reconnectTimer) {
            return;
        }
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.stopped) {
                return;
            }
            this.reconnectDevices().then(() => {
                this.scheduleReconnect();
            }).catch(() => {
                // The retry loop must survive a failed pass.
                this.scheduleReconnect();
            });
        }, this.reconnectInterval);
        // Do not keep the process alive because of this timer.
        if (typeof this.reconnectTimer.unref === "function") {
            this.reconnectTimer.unref();
        }
    }
    unregisterDevice(dev) {
        const miioID = dev.id.replace(/^miio:/, "");
        if (!miioID) {
            this.emit("warning", "Cannot remove device without Device ID");
            return;
        }
        if (this.stopped) {
            delete this.deviceRegistered[miioID];
            return;
        }
        const registered = this.deviceRegistered[miioID];
        if (!registered) {
            this.emit("warning", `${miioID} already removed.`);
            return;
        }
        if (registered.device && (registered.device.miioDevice !== dev)) {
            // Stale "thing:destroyed" event of an already replaced connection.
            // Do not touch the current registration.
            this.emit("debug", `${miioID} stale thing:destroyed event ignored.`);
            return;
        }
        delete this.deviceRegistered[miioID];
        // Keep the device in the reconnect list so it can be created again.
        this.addPendingDevice(registered.configData);
        this.emit("data", miioID, "connected", false);
        this.emit("info", `${miioID} becomes unavailable.`);
    }
    // TODO: fix. Only need public for test
    registerDevice(dev, isAutoDiscovered) {
        return __awaiter(this, void 0, void 0, function* () {
            const miioID = dev.id.replace(/^miio:/, "");
            if (this.deviceRegistered[miioID]) {
                this.emit("info", miioID + " Already registed.");
                this.removePendingDevice({ token: dev.management.token, ip: dev.management.address });
                if (this.deviceRegistered[miioID].device.miioDevice !== dev) {
                    this.destroyDevice(dev);
                }
                return true;
            }
            dev.on("thing:destroyed", () => {
                // Device becomes offline.
                this.unregisterDevice(dev);
            });
            const mgmt = dev.management;
            const miioDeviceVendor = mgmt.model.split(".")[0];
            const miioDeviceType = mgmt.model.split(".")[1];
            const miioDeviceVersion = mgmt.model.split(".")[2];
            const device = yield this.findBestMatchDevice(dev, miioDeviceVendor, miioDeviceType, miioDeviceVersion);
            if (!device) {
                this.emit("warning", mgmt.model + " is not supported for now.");
                return false;
            }
            if (this.deviceRegistered[miioID]) {
                // Another connection to the same device won the race while the device
                // class was loaded. Keep it and drop this connection.
                this.emit("info", miioID + " Already registed.");
                this.removePendingDevice({ token: mgmt.token, ip: mgmt.address });
                this.destroyDevice(dev);
                return true;
            }
            device.on("attrUpdate", (miioId, state, val) => {
                this.emit("debug", `State Change ${miioId} ${state} ${JSON.stringify(val)}`);
                this.emit("data", miioId, state, val);
            });
            device.on("error", (e) => {
                this.emit("error", e);
            });
            device.on("warning", (e) => {
                this.emit("warning", e);
            });
            device.listen(device.properties);
            this.deviceRegistered[miioID] = {
                miioInfo: {
                    id: miioID,
                    vendor: miioDeviceVendor,
                    type: miioDeviceType,
                    version: miioDeviceVersion,
                    model: mgmt.model,
                },
                configData: {
                    name: this.findDeviceDefineInfo(mgmt.token).name || mgmt.model,
                    ip: mgmt.address,
                    token: mgmt.token,
                    polling: this.findDeviceDefineInfo(mgmt.token).polling || device.polling,
                },
                autoDiscovered: isAutoDiscovered,
                device: device
            };
            let pollingMs = this.deviceRegistered[miioID].configData.polling;
            if (pollingMs !== undefined) {
                if (pollingMs < 3000) {
                    pollingMs = 3000;
                    this.deviceRegistered[miioID].configData.polling = 3000;
                }
                dev.updatePollDuration(pollingMs);
            }
            // Device is connected now, it does not need to be retried.
            this.removePendingDevice({ token: mgmt.token, ip: mgmt.address });
            delete this.warnedDevices[this.deviceDefineKey({ token: mgmt.token, ip: mgmt.address })];
            delete this.warnedDevices["ip:" + mgmt.address];
            this.emit("device", this.deviceRegistered[miioID], "add");
            this.emit("data", miioID, "connected", true);
            this.emit("data", miioID, "model", this.deviceRegistered[miioID].miioInfo.model);
            return true;
        });
    }
}
exports.Controller = Controller;
;
