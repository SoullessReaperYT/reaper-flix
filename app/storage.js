const path = require('node:path');
const fs = require('node:fs');

function downloadFolder(app) {
  return path.join(app.getPath('videos'), 'Reaper Flix', 'Downloads');
}

function restore(library, legacyRoot, transfers) {
  const rows = library.records();
  const ids = new Set(rows.map(row => row.id));
  if (legacyRoot && path.isAbsolute(legacyRoot) &&
      (fs.existsSync(path.join(legacyRoot, 'data', 'library.json')) || fs.existsSync(path.join(legacyRoot, 'Downloads')))) {
    try {
      for (const row of library.records(path.join(legacyRoot,'Downloads'))) {
        if (ids.has(row.id)) continue;
        const {file, id, added, ...metadata} = row;
        library.register(file, metadata);
        rows.push(row);
        ids.add(id);
      }
    } catch (error) { console.warn('Previous library unavailable', error.message); }
  }
  for (const row of rows.sort((a,b) => a.added-b.added)) {
    const id = 'saved-' + row.id;
    transfers.set(id, {id, path:row.file, name:path.basename(row.file),
      watchId:row.id, status:'complete', detail:'', progress:1});
  }
}

function allowClose(transfers, dialog, window) {
  if (![...transfers.values()].some(t => ['queued','active'].includes(t.status))) return true;
  return dialog.showMessageBoxSync(window, {
    type:'warning', title:'Reaper Flix',
    message:'A download or video export is still in progress.',
    detail:'Closing now will discard unfinished downloads. Wait until each film shows SAVED.',
    buttons:['Keep downloading','Cancel downloads and quit'], defaultId:0, cancelId:0
  }) === 1;
}
module.exports = { downloadFolder, restore, allowClose };
