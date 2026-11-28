/**
 * Sync feature: Syncthing-backed cross-device sync (Electron only).
 * Setup, device pairing, live folder/device status, reconciliation results and conflicts.
 */
(function () {
  if (typeof window.electronAPI === 'undefined' || !window.electronAPI.sync) {
    return;
  }

  const api = window.electronAPI.sync;
  const POLL_MS = 5000;
  let pollTimer = null;
  let formFilled = false;
  let lastReconcileAt = null;

  const els = {};
  const ids = [
    'syncSetupForm', 'syncFolder', 'syncBrowseBtn', 'syncDeviceName', 'syncUrl', 'syncApiKey', 'syncApiKeyHint',
    'syncSaveBtn', 'syncFormMsg', 'syncAddDeviceForm', 'syncPeerId', 'syncPeerName', 'syncDeviceMsg',
    'syncStatusDot', 'syncStatusText', 'syncNowBtn', 'syncStartBtn', 'syncWebUiBtn', 'syncMyId',
    'syncFolderState', 'syncDevices', 'syncReconcile', 'syncProblems',
  ];

  function bindElements() {
    ids.forEach(id => { els[id] = document.getElementById(id); });
  }

  function escapeHtml(s) {
    if (s == null) return '';
    const div = document.createElement('div');
    div.textContent = s;
    return div.innerHTML;
  }

  function showMsg(el, text, isError) {
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
    el.classList.toggle('text-burgundy', !!isError);
    el.classList.toggle('text-forest-green', !isError);
  }

  function setStatus(state, text) {
    els.syncStatusDot.className = `fetcher-status-dot${state ? ` is-${state}` : ''}`;
    els.syncStatusText.textContent = text;
  }

  function errMsg(err) {
    // Electron prefixes IPC errors with "Error invoking remote method '...': Error: "
    return String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }

  function render(s) {
    if (!formFilled) {
      els.syncFolder.value = s.folder || '';
      els.syncDeviceName.value = s.deviceName || '';
      els.syncUrl.value = s.syncthingUrl || '';
      formFilled = true;
    }
    els.syncApiKeyHint.textContent = {
      settings: 'A key is saved. Leave empty to keep it.',
      detected: 'Key read from the local Syncthing config. Leave empty to keep using it.',
      none: 'No key found. Paste it from Syncthing: Actions > Settings > GUI.',
    }[s.apiKeySource];

    const st = s.syncthing || {};
    els.syncStartBtn.classList.toggle('hidden', st.reachable || !!st.running);

    if (!s.configured) setStatus('', 'Not set up. Choose a sync folder and save.');
    else if (!st.reachable) setStatus('error', st.error || 'Syncthing is not reachable.');
    else if (!st.folder) setStatus('error', 'Syncthing is running, but the RIE folder is not configured. Press Save & Connect.');
    else {
      const fs = st.folderState || {};
      const online = (st.peers || []).filter(p => p.connected).length;
      const busy = fs.state && fs.state !== 'idle';
      setStatus(busy ? 'fetching' : 'done',
        `Syncthing ${st.version || ''} · folder ${fs.state || 'unknown'} · ${online}/${(st.peers || []).length} devices online`);
    }

    els.syncMyId.textContent = st.myID || '—';

    const fs = st.folderState;
    els.syncFolderState.innerHTML = st.folder
      ? `<div class="font-mono text-xs break-all">${escapeHtml(st.folder.path)}</div>
         <div>${escapeHtml(fs?.state || 'unknown')}${st.folder.paused ? ' (paused)' : ''} · ${fs?.globalFiles ?? '?'} files · ${fs?.needFiles ?? 0} to receive</div>`
      : escapeHtml(s.folder ? `Workspace: ${s.folder}` : 'Not configured.');

    const peers = (st.peers || []).map(p => `
      <div class="flex items-center gap-2">
        <span class="fetcher-status-dot ${p.connected ? 'is-done' : ''}"></span>
        <span>${escapeHtml(p.name || p.deviceID.slice(0, 7))}</span>
        <span class="text-xs">${p.connected ? 'online' : 'offline'}${p.shared ? (p.completion != null ? ` · ${Math.floor(p.completion)}% in sync` : '') : ' · folder not shared'}</span>
      </div>`).join('');
    const pending = (st.pendingDevices || []).map(p => `
      <div class="flex items-center gap-2">
        <span>Wants to connect: ${escapeHtml(p.name || p.deviceID.slice(0, 7))}</span>
        <button type="button" class="classical-btn secondary text-xs" data-accept="${escapeHtml(p.deviceID)}" data-name="${escapeHtml(p.name || '')}"><span>Accept</span></button>
      </div>`).join('');
    els.syncDevices.innerHTML = (peers + pending) || 'No other devices yet. Add one on the left.';

    const r = s.lastReconcile;
    els.syncReconcile.innerHTML = r
      ? `<div>Last run ${escapeHtml(new Date(r.at).toLocaleTimeString())}${r.applied
          ? ` · ${r.applied.inserted} added · ${r.applied.updated} updated · ${r.applied.deleted} removed` : ''}</div>
         <div class="text-xs">${(r.peers || []).map(p => escapeHtml(`${p.deviceName || p.deviceId}: ${p.papers} papers`)).join(' · ') || 'No peer manifests yet.'}</div>`
      : 'Not run yet.';
    if (r && r.at !== lastReconcileAt) {
      if (lastReconcileAt && r.applied && (r.applied.inserted || r.applied.updated || r.applied.deleted)) {
        document.dispatchEvent(new CustomEvent('app:libraryUpdated'));
      }
      lastReconcileAt = r.at;
    }

    const problems = [
      ...(s.conflicts || []).map(c => `Conflict copy: ${c}`),
      ...((st.folderErrors) || []).map(e => `${e.path}: ${e.error}`),
      ...((r?.errors) || []).map(e => `${e.file}: ${e.error}`),
    ];
    els.syncProblems.innerHTML = problems.length
      ? `<ul class="list-disc pl-5 text-xs space-y-1">${problems.map(p => `<li class="break-all">${escapeHtml(p)}</li>`).join('')}</ul>
         ${s.conflicts?.length ? '<p class="text-xs italic mt-1">Conflict copies keep both versions. Open both files, keep the one you want, then delete the other.</p>' : ''}`
      : 'None.';
  }

  async function refresh() {
    try {
      render(await api.getStatus());
    } catch (err) {
      setStatus('error', `Could not read sync status: ${errMsg(err)}`);
    }
  }

  async function withButton(btn, fn) {
    if (btn) btn.disabled = true;
    try { await fn(); } finally { if (btn) btn.disabled = false; }
  }

  function onSave(e) {
    e.preventDefault();
    withButton(els.syncSaveBtn, async () => {
      showMsg(els.syncFormMsg, 'Saving…');
      try {
        const res = await api.configure({
          folder: els.syncFolder.value,
          deviceName: els.syncDeviceName.value,
          syncthingUrl: els.syncUrl.value,
          syncthingApiKey: els.syncApiKey.value,
        });
        els.syncApiKey.value = '';
        render(res.status);
        showMsg(els.syncFormMsg, res.syncthingError
          ? `Workspace saved (${res.copied} files copied), but Syncthing: ${res.syncthingError}`
          : `Connected. ${res.copied} existing files copied into the sync folder.`, !!res.syncthingError);
        document.dispatchEvent(new CustomEvent('app:libraryUpdated'));
      } catch (err) {
        showMsg(els.syncFormMsg, errMsg(err), true);
      }
    });
  }

  async function addDevice(deviceId, name) {
    try {
      const res = await api.addDevice(deviceId, name);
      showMsg(els.syncDeviceMsg, `Device ${res.deviceID.slice(0, 7)} added. Add this device's ID on the other computer too.`);
      els.syncAddDeviceForm.reset();
      refresh();
    } catch (err) {
      showMsg(els.syncDeviceMsg, errMsg(err), true);
    }
  }

  function startPolling() {
    if (pollTimer) return;
    refresh();
    pollTimer = setInterval(refresh, POLL_MS);
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function init() {
    bindElements();
    if (!els.syncSetupForm) return;

    els.syncSetupForm.addEventListener('submit', onSave);
    els.syncBrowseBtn.addEventListener('click', async () => {
      const dir = await api.selectFolder().catch(() => null);
      if (dir) els.syncFolder.value = dir;
    });
    els.syncAddDeviceForm.addEventListener('submit', (e) => {
      e.preventDefault();
      addDevice(els.syncPeerId.value, els.syncPeerName.value);
    });
    els.syncDevices.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-accept]');
      if (btn) withButton(btn, () => addDevice(btn.dataset.accept, btn.dataset.name));
    });
    els.syncNowBtn.addEventListener('click', () => withButton(els.syncNowBtn, async () => {
      setStatus('fetching', 'Syncing…');
      try {
        const res = await api.syncNow();
        if (res.scanError) showMsg(els.syncFormMsg, `Rescan skipped: ${res.scanError}`, true);
      } catch (err) {
        showMsg(els.syncFormMsg, errMsg(err), true);
      }
      refresh();
    }));
    els.syncStartBtn.addEventListener('click', () => withButton(els.syncStartBtn, async () => {
      try {
        await api.startSyncthing();
        setStatus('fetching', 'Starting Syncthing…');
        setTimeout(refresh, 3000);
      } catch (err) {
        setStatus('error', errMsg(err));
      }
    }));
    els.syncWebUiBtn.addEventListener('click', () => api.openWebUI().catch(err => setStatus('error', errMsg(err))));
  }

  document.addEventListener('app:viewChanged', (e) => {
    if (e.detail?.view === 'sync') startPolling();
    else stopPolling();
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
