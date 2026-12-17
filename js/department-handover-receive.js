(() => {
  "use strict";

  const desks = { lab_glass: "Laboratory", frame_department: "B-DEPT" };
  const heading = document.querySelector(".lab-heading");
  if (!heading) return;
  const launcher = document.createElement("button");
  launcher.type = "button";
  launcher.className = "secondary-button";
  launcher.textContent = "Receive handover";
  launcher.hidden = true;
  heading.append(launcher);

  const dialog = document.createElement("dialog");
  dialog.className = "handover-receive-dialog";
  dialog.setAttribute("aria-labelledby", "handover-receive-title");
  dialog.innerHTML = `
    <form>
      <h2 id="handover-receive-title"></h2>
      <label>Scan the received phone's IMEI
        <input type="text" name="imei" inputmode="numeric" pattern="[0-9]{15}" maxlength="15" required autocomplete="off">
      </label>
      <p role="status" aria-live="polite"></p>
      <div>
        <button type="submit" class="primary-button">Confirm receipt</button>
        <button type="button" class="secondary-button" data-close>Close</button>
      </div>
    </form>`;
  document.body.append(dialog);
  const form = dialog.querySelector("form");
  const field = form.elements.imei;
  const status = dialog.querySelector("[role=status]");
  const submit = form.querySelector("[type=submit]");
  const desk = () => window.GREENLOOP_PAGE_ACCESS?.pageKey;
  const canReceive = () => !locked && Boolean(desks[desk()]) && window.GREENLOOP_CAN?.("entry", desk()) === true;
  let locked = false;
  let ticket = 0;
  let busy = false;

  function close() {
    ++ticket;
    dialog.close();
    form.reset();
    status.textContent = "";
    busy = false;
    field.disabled = submit.disabled = false;
  }

  function sync() {
    close();
    launcher.hidden = !canReceive();
  }

  launcher.addEventListener("click", () => {
    if (!canReceive()) return;
    dialog.querySelector("h2").textContent = "Receive handover · " + desks[desk()];
    dialog.showModal();
    field.focus();
  });
  dialog.querySelector("[data-close]").addEventListener("click", close);
  dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !dialog.open || !canReceive()) return;
    const imei = field.value.trim();
    if (!/^[0-9]{15}$/.test(imei)) return;
    const currentDesk = desk();
    const request = ++ticket;
    busy = field.disabled = submit.disabled = true;
    status.classList.remove("is-error");
    status.textContent = "Recording receipt…";
    try {
      const { data, error } = await window.GREENLOOP_GET_CLIENT().rpc("receive_department_handover_v1", {
        p_imei: imei, p_desk: currentDesk
      });
      if (request !== ticket || !dialog.open || !canReceive()) return;
      if (error) throw error;
      if (!Number.isFinite(Date.parse(data?.received_at)) || typeof data.already_received !== "boolean") {
        throw Error("Receipt could not be verified. Scan the phone again.");
      }
      status.textContent = (data.already_received ? "Already received · " : "Receipt recorded · ") + (data.imei || imei);
      field.value = "";
      document.dispatchEvent(new Event("greenloop:department-handover-received"));
    } catch (error) {
      if (request !== ticket || !dialog.open || !canReceive()) return;
      status.textContent = error.message || "Phone could not be received. Scan again.";
      status.classList.add("is-error");
    } finally {
      if (request === ticket && dialog.open && canReceive()) {
        busy = field.disabled = submit.disabled = false;
        field.focus();
        field.select();
      }
    }
  });
  window.GREENLOOP_ACCESS_READY?.then(sync).catch(() => { launcher.hidden = true; });
  window.addEventListener("greenloop:permissions-changed", sync);
  for (const event of ["greenloop:office-locked", "greenloop:signed-out", "pagehide"]) {
    window.addEventListener(event, () => { locked = true; sync(); });
  }
})();
