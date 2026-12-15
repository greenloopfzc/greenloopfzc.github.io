(() => {
  "use strict";

  const endpoint = "http://127.0.0.1:51892/v1/device";
  const threeUToolsEndpoint = "http://127.0.0.1:51894/v1/device";
  let lastFingerprint = "";
  let polling = false;
  let forceReaderRead = false;
  let readerState = "";
  let legacyIdentityCheck = null;
  let usbKey = "";
  let revision = 0;
  let colorRequest = null;
  let nextColorAttempt = 0;
  let connectedIpad = null;
  let connectedIpadAt = 0;
  let connectedIpadFingerprint = "";
  let batchContext = "";
  let legacyReaderUntil = 0;
  let batchReaderReady = false;
  const batchDevices = new Map();
  const batchTarget = /^(?:ios:(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{8}-[0-9a-fA-F]{16})|android:[A-Za-z0-9._-]{1,128})$/;
  window.GREENLOOP_GET_CONNECTED_IPAD = () =>
    Date.now()-connectedIpadAt<30000 ? connectedIpad : null;
  const canRead = () => !stopped && ["view", "edit"].includes(window.GREENLOOP_PAGE_ACCESS?.accessLevel) &&
    (!window.GREENLOOP_CAN || window.GREENLOOP_CAN("view", window.GREENLOOP_PAGE_ACCESS?.pageKey) === true);
  const current = ticket => ticket === revision && canRead();
  window.GREENLOOP_GET_CONNECTED_DEVICE = () =>
    Date.now() - (window.GREENLOOP_LAST_DEVICE_AT || 0) < 30000 ? window.GREENLOOP_LAST_DEVICE : null;
  const appleSalesRegions = new Map([
    ["VC/A", "Canada"], ["C/A", "Canada"], ["CL/A", "Canada"],
    ["LL/A", "United States"], ["CH/A", "Mainland China"], ["ZP/A", "Hong Kong / Macau"],
    ["J/A", "Japan"], ["KH/A", "South Korea"], ["VN/A", "Vietnam"], ["TA/A", "Taiwan"],
    ["ZA/A", "Singapore / Malaysia"], ["AB/A", "United Arab Emirates"], ["X/A", "Australia / New Zealand"],
    ["B/A", "United Kingdom / Ireland"], ["ZD/A", "Central Europe"]
  ]);

  function formatPhoneRegion(value) {
    const source = String(value || "").trim();
    if (!source) return "";
    const match = source.toUpperCase().match(/\b([A-Z]{1,3}\/A)\b/);
    const code = match?.[1] || "";
    const country = appleSalesRegions.get(code);
    if (!country) return source;
    return source.toLocaleLowerCase().includes(country.toLocaleLowerCase()) ? source : `${code} — ${country}`;
  }
  let stopped = false;

  // Apple's U.S. Education Institution Price List, 2 Dec 2024, p. 22.
  // Match the actual order part number. The hardware model alone has both finishes.
  const ipadProM4Colors = new Map([
    ["MVX23LL/A","Space Black"],["MVX43LL/A","Space Black"],["MVX63LL/A","Space Black"],
    ["MVX83LL/A","Space Black"],["MWRF3LL/A","Space Black"],["MWRH3LL/A","Space Black"],
    ["MVX33LL/A","Silver"],["MVX53LL/A","Silver"],["MVX73LL/A","Silver"],
    ["MVX93LL/A","Silver"],["MWRG3LL/A","Silver"],["MWRJ3LL/A","Silver"]
  ]);

  function normalise(payload) {
    const source = payload?.device || payload || {};
    const batteryRaw = source.batteryHealth ?? source.battery_health;
    const platform = source.platform === "android" ? "android" : "ios";
    const imei = String(source.imei || source.imei1 || "").replace(/[\s-]/g, "");
    const serialNumber = String(source.serialNumber || source.serial_number || "").trim();
    return {
      imei: /^\d{15}$/.test(imei) ? imei : "",
      imei2: /^\d{15}$/.test(String(source.imei2 || source.imei_2 || "").trim()) && String(source.imei2 || source.imei_2).trim() !== imei ? String(source.imei2 || source.imei_2).trim() : "",
      identitySchemaVersion: Number(source.identitySchemaVersion || 0),
      platform,
      brand: String(source.brand || (platform === "ios" ? "Apple" : "")).trim(),
      connectionId: String(source.connectionId || (source.udid ? `ios:${source.udid}` : platform === "ios" && /^\d{15}$/.test(imei) ? `ios:${imei}` : "")),
      model: String(source.model || source.productName || "").trim(),
      productType: String(source.productType || "").trim(),
      partNumber: String(source.partNumber || "").trim().toUpperCase(),
      storageGb: Number(source.storageGb || source.storage_gb || source.capacity || 0) || "",
      color: String(source.color || source.deviceColor || "").trim(),
      batteryHealth: batteryRaw === "" || batteryRaw === null || batteryRaw === undefined
        ? ""
        : (Number.isInteger(Number(batteryRaw)) && Number(batteryRaw) >= 0 && Number.isFinite(Number(batteryRaw)) ? Math.min(100, Number(batteryRaw)) : ""),
      batteryHealthUnavailable: platform === "android" && source.batteryHealthUnavailable === true,
      batteryHealthSource: String(source.batteryHealthSource || "device"),
      serialNumber,
      phoneRegion: (platform === "ios" ? formatPhoneRegion : (value) => String(value || "").trim())(source.phoneRegion || source.phone_region || source.specificationRegion || source.specification_region || source.region)
    };
  }

  function hasAppleReadError(device) {
    return device.platform === "ios" && /^(?:error\s*:|no device (?:found|connected)\b)/i.test(device.model);
  }

  async function readThreeUToolsDevice() {
    const response = await fetch(threeUToolsEndpoint, { cache: "no-store", signal: AbortSignal.timeout(2500) });
    if (!response.ok) return null;
    const payload = await response.json();
    if (payload?.ok === false) return null;
    const device = normalise(payload);
    return /^\d{15}$/.test(device.imei) ? device : null;
  }

  function fillMissingColorFrom3uTools(device, ticket) {
    const now = Date.now();
    if (device.platform === "android" || !device.imei || window.GREENLOOP_LAST_DEVICE?.color ||
        colorRequest || now < nextColorAttempt) return;
    nextColorAttempt = now + 1500;
    const request = readThreeUToolsDevice();
    colorRequest = request;
    void request.then(fallback => {
      if (!current(ticket) || colorRequest !== request || fallback?.imei !== device.imei) return;
      const active = window.GREENLOOP_LAST_DEVICE;
      if (!active || active.connectionId !== device.connectionId || active.imei !== device.imei ||
          Date.now() - window.GREENLOOP_LAST_DEVICE_AT >= 30000) return;
      publishDevice({
        ...active,
        color: active.color || fallback.color,
        imei2: active.imei2 || fallback.imei2,
        serialNumber: active.serialNumber || fallback.serialNumber,
        phoneRegion: active.phoneRegion || fallback.phoneRegion
      }, false);
    }).catch(() => {
      // Color can still be read in a later USB response or entered manually.
    }).finally(() => {
      if (colorRequest === request) colorRequest = null;
    });
  }

  function publishDevice(device, fresh = true) {
    const previous = window.GREENLOOP_LAST_DEVICE;
    const samePhone = previous?.connectionId && previous.connectionId === device.connectionId && (!previous.imei || !device.imei || previous.imei === device.imei);
    if (!samePhone) window.GREENLOOP_CABLE_CONNECTION_ID = (window.GREENLOOP_CABLE_CONNECTION_ID || 0) + 1;
    if (samePhone) {
      // Late/partial USB responses enrich the same phone, never erase good data.
      device = { ...device };
      const missingBattery = device.batteryHealth === "" || device.batteryHealth == null;
      for (const key of ["imei", "imei2", "brand", "model", "storageGb", "color", "batteryHealth", "serialNumber", "phoneRegion"]) {
        if (device[key] === "" || device[key] == null) device[key] = previous[key];
      }
      if (missingBattery) device.batteryHealthSource = previous.batteryHealthSource;
    }
    if (device.batteryHealth !== "" && device.batteryHealth != null) device.batteryHealthUnavailable = false;
    const fingerprint = JSON.stringify(device);
    if (fresh) window.GREENLOOP_LAST_DEVICE_AT = Date.now();
    if (fingerprint === lastFingerprint) return false;
    lastFingerprint = fingerprint;
    window.GREENLOOP_LAST_DEVICE = device;
    window.dispatchEvent(new CustomEvent("greenloop:device", { detail: device }));
    return true;
  }
  function publishReaderState(state, message = "") {
    const key = `${state}:${message}`;
    if (key === readerState) return;
    readerState = key;
    window.GREENLOOP_READER_STATUS = { state, message };
    window.dispatchEvent(new CustomEvent("greenloop:device-reader-status", { detail: { state, message } }));
  }
  function forgetConnection() {
    lastFingerprint = "";
    window.GREENLOOP_LAST_DEVICE = null;
    window.GREENLOOP_LAST_DEVICE_AT = 0;
  }

  function resetReader() {
    revision += 1;
    usbKey = "";
    legacyIdentityCheck = null;
    colorRequest = null;
    nextColorAttempt = 0;
    connectedIpad=null;
    connectedIpadAt=0;
    connectedIpadFingerprint="";
    forgetConnection();
  }

  async function pollConnectedBatch(context, ticket, refresh) {
    const request = window.GREENLOOP_READER_CONNECTION?.fetch;
    if (!request || (!refresh && Date.now() < legacyReaderUntil)) return false;
    const active = () => current(ticket) && !document.hidden && window.GREENLOOP_BATCH_CABLE_CONTEXT?.() === context;
    const status = (devices, warning = "") => {
      if (!active()) return;
      const problems = devices.flatMap(({key,state,platform}) => {
        const note = state === "device" ? batchDevices.get(key)?.problem
          : state === "unauthorized" ? "Allow USB debugging" : "USB connection unavailable";
        return note ? [(platform === "ios" ? "Apple" : "Android") + " · " + key.slice(-4) + " · " + note] : [];
      });
      window.GREENLOOP_BATCH_CABLE_STATUS?.(devices.length, problems, warning);
      const total = devices.length;
      publishReaderState(total ? "ready" : "waiting", total
        ? `${total} phone${total === 1 ? "" : "s"} connected by USB. Details load in Bulk IMEI entry.`
        : warning || "Connect an unlocked phone by USB.");
    };
    let response;
    try {
      response = await request("/v1/devices", { timeoutMs: 24000 });
    } catch (_) {
      if (batchReaderReady) status([], "Cable Reader temporarily unavailable.");
      return batchReaderReady;
    }
    if (!active()) return true;
    if (response.status === 404) {
      batchReaderReady = false;
      batchDevices.clear();
      legacyReaderUntil = Date.now() + 30000;
      return false;
    }
    try {
      const payload = await response.json();
      if (!active()) return true;
      if (!response.ok || payload?.ok !== true || !Array.isArray(payload.devices) ||
          payload.devices.some(d => !batchTarget.test(d?.key || "") || d.platform !== d.key.split(":")[0]) ||
          new Set(payload.devices.map(d => d.key)).size !== payload.devices.length) {
        status([], "USB device list could not be verified.");
        return true;
      }
      const devices = payload.devices;
      batchReaderReady = true;
      const attached = new Set(devices.map(d => d.key));
      for (const key of batchDevices.keys()) if (!attached.has(key)) batchDevices.delete(key);
      for (const {key} of devices) {
        if (!batchDevices.has(key)) batchDevices.set(key, { retryAfter: 0 });
        if (refresh) batchDevices.get(key).retryAfter = 0;
      }
      const deliver = (key) => {
        const entry = batchDevices.get(key);
        if (active() && entry.device && entry.delivered !== context &&
            window.GREENLOOP_BATCH_CABLE_RECEIVE?.(entry.device, context)) entry.delivered = context;
      };
      for (const {key,state} of devices) if (state === "device") deliver(key);
      status(devices, payload.message || "");
      const target = devices.filter(d => d.state === "device" && batchDevices.get(d.key).retryAfter <= Date.now())
        .sort((a,b) => batchDevices.get(a.key).retryAfter - batchDevices.get(b.key).retryAfter)[0];
      if (!target || !active()) return true;
      const entry = batchDevices.get(target.key);
      entry.retryAfter = Date.now() + 6000;
      try {
        const read = await request("/v1/devices?target=" + target.key, { timeoutMs: 24000 });
        const result = await read.json();
        if (!active()) return true;
        if (!read.ok || result?.ok !== true) {
          entry.problem = target.platform === "ios" ? "Unlock the phone and tap Trust" : "Check USB and USB debugging";
        } else {
          const phone = normalise(result);
          if (phone.connectionId !== target.key || phone.platform !== target.platform) {
            entry.problem = "USB identity could not be verified";
          } else if (hasAppleReadError(phone) || (phone.platform === "ios" && !phone.imei && !phone.serialNumber && !phone.model)) {
            entry.problem = "Read failed — unlock, tap Trust or reconnect";
          } else if (!phone.imei && /^iPad\d+,\d+$/i.test(phone.productType)) {
            entry.problem = "Use iPad (Wi-Fi) entry for serial number";
            entry.retryAfter = Infinity;
          } else {
            entry.problem = "";
            if (devices.length === 1 && phone.platform === "ios" && phone.imei && !phone.color) {
              const fallback = await readThreeUToolsDevice().catch(() => null);
              if (!active()) return true;
              if (fallback?.imei === phone.imei) phone.color = fallback.color;
            }
            const fingerprint = JSON.stringify(phone);
            if (entry.fingerprint !== fingerprint) {
              entry.device = phone;
              entry.fingerprint = fingerprint;
              entry.delivered = "";
            }
            if (phone.imei && phone.brand && phone.model && phone.storageGb && phone.color &&
                phone.batteryHealth !== "" && (phone.platform === "android" || phone.identitySchemaVersion === 2)) {
              entry.retryAfter = Infinity;
            }
            deliver(target.key);
          }
        }
      } catch (_) {
        entry.problem = "USB read timed out";
      }
      status(devices, payload.message || "");
    } catch (_) {
      status([], "USB device list could not be read.");
    }
    return true;
  }

  async function poll() {
    if (document.hidden || polling || !canRead()) return;
    polling = true;
    const context = window.GREENLOOP_BATCH_CABLE_CONTEXT?.() || "";
    if (context !== batchContext) {
      if (!context || !batchContext) batchDevices.clear();
      batchContext = context;
      resetReader();
    }
    let ticket = revision;
    let verifyingIdentity = false;
    try {
      if (context && await pollConnectedBatch(context, ticket, forceReaderRead)) {
        forceReaderRead = false;
        return;
      }
      if (!current(ticket) || (window.GREENLOOP_BATCH_CABLE_CONTEXT?.() || "") !== context) return;
      let device = null;
      let readerResponded = false;
      let readerMessage = "";
      let readerCode = "";
      if (!window.GREENLOOP_LAST_DEVICE && !connectedIpad) publishReaderState("reading", "Reading connected phone...");
      const readerPath = forceReaderRead ? "/v1/device?refresh=1" : "/v1/device";
      forceReaderRead = false;
      try {
        // USB startup and optional diagnostics are bounded by the local helper.
        const request = window.GREENLOOP_READER_CONNECTION?.fetch ||
          ((path, {timeoutMs,...options}) => fetch(new URL(path, endpoint).href, { ...options, signal: AbortSignal.timeout(timeoutMs) }));
        const response = await request(readerPath, { cache: "no-store", timeoutMs: 24000 });
        const payload = await response.json();
        readerResponded = true;
        readerCode = payload?.code || "";
        readerMessage = payload?.message || "Connect one unlocked phone and accept Trust if asked.";
        if (response.ok && payload?.ok !== false) device = normalise(payload);
      } catch (_) {
        // A 3uTools-only receiving PC may not run the local Greenloop helper.
      }
      if (!current(ticket) || (window.GREENLOOP_BATCH_CABLE_CONTEXT?.() || "") !== context) return;
      if (readerCode === "multiple-devices" && window.GREENLOOP_PAGE_ACCESS?.pageKey === "imei_entry") {
        if (document.querySelector("#device-platform")?.value !== "ipad_wifi") {
          readerMessage = context
            ? "Multiple phones detected. Update Cable Reader to load their details together."
            : document.querySelector("#stock-batch")?.value
              ? "Multiple phones detected. Wait for the receipt's Bulk IMEI entry lines to load."
              : "Multiple phones detected. Select a supplier receipt to load their details.";
        }
      }
      if (readerResponded && window.GREENLOOP_PAGE_ACCESS?.pageKey==="imei_entry" && device
          && !device.imei && !device.imei2 && /^iPad\d+,\d+$/i.test(device.productType)
          && /^(?=.*[A-Z])[A-Z0-9]{5,32}$/i.test(device.serialNumber) && device.connectionId) {
        const oldKey=connectedIpad?.connectionId;
        if (oldKey!==device.connectionId) resetReader();
        const model = device.productType==="iPad16,5" ? "iPad Pro 13-inch (M4)"
          : /^iPad\s/i.test(device.model) ? device.model : "";
        const color = device.color || (device.productType==="iPad16,5" ? ipadProM4Colors.get(device.partNumber) : "") || "";
        connectedIpad={...device,model,color};
        connectedIpadAt=Date.now();
        const fingerprint=JSON.stringify(connectedIpad);
        publishReaderState("serial_ready","iPad detected. Select iPad (Wi-Fi) to register by serial number.");
        if (fingerprint!==connectedIpadFingerprint) {
          connectedIpadFingerprint=fingerprint;
          window.dispatchEvent(new CustomEvent("greenloop:ipad-serial",{detail:connectedIpad}));
        }
        return;
      }
      // A known disconnected or locked phone must never be replaced with old OCR.
      if (!readerResponded && (!device || !/^\d{15}$/.test(device.imei))) {
        try { device = await readThreeUToolsDevice(); } catch (_) { device = null; }
      }
      if (!current(ticket)) return;
      if (!device || (!/^\d{15}$/.test(device.imei) && !(device.platform === "android" && device.connectionId))) {
        resetReader();
        publishReaderState(readerResponded ? "waiting" : "offline", readerResponded ? readerMessage : "Cable reader unavailable. Start Greenloop Cable Reader; allow local-network access if your browser asks.");
        return;
      }

      const physicalKey = JSON.stringify([device.platform, device.connectionId, device.imei]);
      if (usbKey !== physicalKey) {
        resetReader();
        usbKey = physicalKey;
        ticket = revision;
      }
      if (/^\d{15}$/.test(device.imei)) {
        verifyingIdentity = true;
        const scanned = device.imei;
        const isCurrent = () => current(ticket);
        if (window.GREENLOOP_IMEI_CANONICAL) {
          // This protected lookup already verifies the saved primary IMEI.
          const identities = await window.GREENLOOP_IMEI_CANONICAL.resolve([scanned], isCurrent);
          if (!isCurrent()) return;
          const identity = identities.get(scanned);
          if (!identity) throw new Error("Phone identity unavailable.");
          if (identity.imei !== scanned) device = { ...device, imei: identity.imei, imei2: scanned };
        } else if (window.GREENLOOP_IMEI_STAGE_NOTICE?.checkPrimary) {
          // Older pages may have only the stage lookup.
          if (legacyIdentityCheck?.imei !== scanned) {
            const allowed = await window.GREENLOOP_IMEI_STAGE_NOTICE.checkPrimary(scanned, { isCurrent });
            if (!isCurrent()) return;
            legacyIdentityCheck = { imei: scanned, allowed };
          }
          if (!legacyIdentityCheck.allowed) {
            forgetConnection();
            publishReaderState("waiting", "Duplicate phone - the cable IMEI belongs to this phone's main IMEI. Use IMEI 1.");
            return;
          }
        }
        verifyingIdentity = false;
      }
      if (!current(ticket)) return;
      publishReaderState("ready");
      publishDevice(device);
      fillMissingColorFrom3uTools(device, ticket);
    } catch (_) {
      if (!current(ticket)) return;
      resetReader();
      publishReaderState(verifyingIdentity ? "waiting" : "offline", verifyingIdentity
        ? "Phone read, but its IMEI could not be verified. Read again."
        : "Cable reader could not respond. Start Greenloop Cable Reader, then retry.");
    } finally {
      polling = false;
      if (forceReaderRead && canRead() && !document.hidden) queueMicrotask(poll);
    }
  }

  function stopReader() { stopped = true; batchDevices.clear(); resetReader(); }
  for (const name of ["pagehide", "beforeunload", "greenloop:office-locked", "greenloop:signed-out"]) {
    window.addEventListener(name, stopReader);
  }
  window.addEventListener("greenloop:permissions-changed", () => { resetReader(); void poll(); });
  document.addEventListener("greenloop:workflow-committed", () => { legacyIdentityCheck = null; });
  window.addEventListener("focus", poll);
  window.addEventListener("greenloop:retry-device", () => {
    forceReaderRead = true;
    resetReader();
    publishReaderState("reading", "Reading connected phone...");
    void poll();
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
  window.setInterval(poll, 900);
  window.setTimeout(poll, 100);
})();
