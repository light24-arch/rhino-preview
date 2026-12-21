using System;
using System.IO;
using System.Text.Json;
using System.Collections.Generic;
using Rhino;

// Replace the values and edit body with the approved, prepared modeling changes.
string runtime = __LIVE_RUNTIME__;
string expectedRevision = __LIVE_REVISION__;
var expectedTargets = __LIVE_TARGETS__; // Dictionary<Guid, uint>: geometry CRC
var doc = __rhino_doc__;
var stateDirectory = Path.Combine(runtime, "state");
using var currentFile = JsonDocument.Parse(File.ReadAllText(Path.Combine(stateDirectory, "current.json")));
using var bridgeFile = JsonDocument.Parse(File.ReadAllText(Path.Combine(stateDirectory, "live", "connection.json")));
using var controlFile = JsonDocument.Parse(File.ReadAllText(Path.Combine(stateDirectory, "live", "control.json")));
var current = currentFile.RootElement;
var bridge = bridgeFile.RootElement;
var control = controlFile.RootElement;
var binding = current.GetProperty("liveBinding");
var rhino = current.GetProperty("rhinoDocument");
var bindingId = binding.GetProperty("id").GetString();
if (current.GetProperty("revision").GetString() != expectedRevision ||
    bindingId != bridge.GetProperty("bindingId").GetString() ||
    bindingId != control.GetProperty("bindingId").GetString() ||
    control.GetProperty("mode").GetString() != "running" ||
    !bridge.GetProperty("connected").GetBoolean() ||
    bridge.GetProperty("paused").GetBoolean() ||
    DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - bridge.GetProperty("heartbeat").GetInt64() > 8000 ||
    bridge.GetProperty("generation").GetInt64() != binding.GetProperty("generation").GetInt64() ||
    bridge.GetProperty("snapshotGeneration").GetInt64() != binding.GetProperty("generation").GetInt64() ||
    bridge.GetProperty("slot").GetString() != rhino.GetProperty("slot").GetString() ||
    RhinoDoc.ActiveDoc?.RuntimeSerialNumber != doc.RuntimeSerialNumber ||
    rhino.GetProperty("runtimeSerialNumber").GetUInt32() != doc.RuntimeSerialNumber ||
    bridge.GetProperty("documentSerial").GetUInt32() != doc.RuntimeSerialNumber ||
    !string.Equals(doc.Path ?? "", rhino.GetProperty("documentPath").GetString(), StringComparison.OrdinalIgnoreCase))
    throw new InvalidOperationException("Rhino 文档或预览版本已变化，请重新同步并定位。");

foreach (var expected in expectedTargets)
{
    var obj = doc.Objects.FindId(expected.Key);
    if (obj == null || obj.Geometry.DataCRC(0) != expected.Value)
        throw new InvalidOperationException("构件状态已经变化：" + expected.Key);
}

// Rhino may already be recording the script's command. Otherwise start a single
// undo record that covers every approved change in this script.
uint undoRecord = 0;
if (!doc.UndoRecordingIsActive)
{
    undoRecord = doc.BeginUndoRecord(__LIVE_UNDO_NAME__);
    if (undoRecord == 0) throw new InvalidOperationException("Rhino 无法开启撤销记录。");
}
try
{
    __LIVE_EDIT_BODY__
}
finally
{
    if (undoRecord != 0) doc.EndUndoRecord(undoRecord);
    doc.Views.Redraw();
    if (AppDomain.CurrentDomain.GetData("RhinoPreview.LiveChanged") is Action changed) changed();
}
