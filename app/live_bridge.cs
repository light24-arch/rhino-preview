using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using Rhino;
using Rhino.Commands;
using Rhino.DocObjects;
using Rhino.DocObjects.Tables;
using Rhino.FileIO;
using Rhino.Geometry;

// The connection command replaces these three values before executing in Rhino MCP.
var runtimePath = __LIVE_RUNTIME__;
var slotId = __LIVE_SLOT__;
uint expectedSerial = __LIVE_SERIAL__;
var target = __rhino_doc__;
if (target.RuntimeSerialNumber != expectedSerial || RhinoDoc.ActiveDoc?.RuntimeSerialNumber != expectedSerial)
    throw new InvalidOperationException("目标 Rhino 文档已切换");

const string registryKey = "RhinoPreview.LiveBridge";
if (AppDomain.CurrentDomain.GetData(registryKey) is Action stopPrevious)
    stopPrevious();
var bridge = new PreviewLiveBridge(target, slotId, runtimePath);
bridge.Start();
AppDomain.CurrentDomain.SetData(registryKey, (Action)bridge.Dispose);
AppDomain.CurrentDomain.SetData("RhinoPreview.LiveChanged", (Action)bridge.MarkEdited);
AppDomain.CurrentDomain.SetData("RhinoPreview.LiveChangedIds", (Action<Guid[]>)bridge.MarkEditedIds);
Console.WriteLine("Rhino Preview live connected: " + bridge.BindingId);

sealed class PreviewLiveBridge : IDisposable
{
    readonly RhinoDoc doc;
    readonly uint serial;
    readonly string slot, documentPath, title, directory, snapshots;
    readonly object gate = new object();
    readonly HashSet<Guid> changedObjects = new HashSet<Guid>();
    readonly HashSet<int> changedLayers = new HashSet<int>();
    readonly HashSet<int> changedDefinitions = new HashSet<int>();
    readonly HashSet<Guid> definitionMembers = new HashSet<Guid>();
    readonly Dictionary<uint, List<MoveCandidate>> pendingMoves = new Dictionary<uint, List<MoveCandidate>>();
    readonly Dictionary<Guid, MoveCandidate> translations = new Dictionary<Guid, MoveCandidate>();
    sealed record MoveCandidate(Guid Id, uint Crc, string Attributes, double[] Offset);
    long publishedGeneration;
    bool forceFull = true;
    string snapshotKind = "full";
    long captureMilliseconds;
    Timer heartbeat;
    long generation = 1, snapshotGeneration, failedGeneration, controlNonce;
    bool connected = true, paused, capturing, awaitingAck, closed, disposed;
    string snapshotFile, error;
    DateTime lastEdit = DateTime.UtcNow;
    DateTime nextPoll = DateTime.MinValue;

    public string BindingId { get; } = Guid.NewGuid().ToString("N");

    public PreviewLiveBridge(RhinoDoc document, string slotId, string runtime)
    {
        doc = document;
        serial = doc.RuntimeSerialNumber;
        slot = slotId;
        documentPath = doc.Path ?? "";
        title = string.IsNullOrWhiteSpace(doc.Name) ? "未命名 Rhino 文档" : System.IO.Path.GetFileNameWithoutExtension(doc.Name);
        directory = System.IO.Path.Combine(runtime, "state", "live");
        snapshots = System.IO.Path.Combine(directory, BindingId);
    }

    string Location(string name) => System.IO.Path.Combine(directory, name);

    static void WriteJson(string path, object value)
    {
        var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, JsonSerializer.Serialize(value));
            for (int retry = 0; ; retry++)
            {
                try { File.Move(temporary, path, true); break; }
                catch (Exception ex) when ((ex is IOException || ex is UnauthorizedAccessException) && retry < 4)
                { Thread.Sleep(15 * (retry + 1)); }
            }
        }
        finally
        {
            try { if (File.Exists(temporary)) File.Delete(temporary); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    JsonDocument ReadJson(string name)
    {
        try { return JsonDocument.Parse(File.ReadAllText(Location(name))); }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (JsonException) { return null; }
    }

    void Status()
    {
        // Call under gate. The timer never reads Rhino document objects.
        try
        {
            WriteJson(Location("connection.json"), new
            {
                bindingId = BindingId, slot, documentSerial = serial, documentPath, title,
                pid = System.Environment.ProcessId, connected, paused, closed, generation,
                snapshotGeneration, snapshotFile, snapshotKind, capturing, error, captureMilliseconds,
                heartbeat = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            });
        }
        catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
        { /* A Windows file share/rename conflict is temporary; retry on the next heartbeat. */ }
    }

    public void Start()
    {
        Directory.CreateDirectory(snapshots);
        WriteJson(Location("control.json"), new { bindingId = BindingId, mode = "running", nonce = 0 });
        RhinoDoc.AddRhinoObject += OnObject;
        RhinoDoc.DeleteRhinoObject += OnObject;
        RhinoDoc.UndeleteRhinoObject += OnObject;
        RhinoDoc.ReplaceRhinoObject += OnReplace;
        RhinoDoc.ModifyObjectAttributes += OnAttributes;
        RhinoDoc.BeforeTransformObjects += OnBeforeTransform;
        RhinoDoc.AfterTransformObjects += OnTransform;
        RhinoDoc.LayerTableEvent += OnLayer;
        RhinoDoc.InstanceDefinitionTableEvent += OnDefinition;
        RhinoDoc.ActiveDocumentChanged += OnActiveDocument;
        RhinoDoc.CloseDocument += OnCloseDocument;
        Command.UndoRedo += OnUndoRedo;
        Command.EndCommand += OnCommandEnded;
        RhinoApp.Idle += OnIdle;
        lock (gate) Status();
        heartbeat = new Timer(_ =>
        {
            // An exception on a ThreadPool timer would terminate Rhino.
            try { lock (gate) { if (!disposed) Status(); } }
            catch (Exception) { }
        }, null, 1000, 1000);
    }

    bool BoundActive() => !closed && RhinoDoc.ActiveDoc?.RuntimeSerialNumber == serial &&
        string.Equals(doc.Path ?? "", documentPath, StringComparison.OrdinalIgnoreCase);

    bool Owns(RhinoDoc candidate) => candidate?.RuntimeSerialNumber == serial;

    void Dirty(Guid id = default)
    {
        lock (gate)
        {
            if (disposed || closed || capturing) return;
            if (id != Guid.Empty) changedObjects.Add(id);
            lastEdit = DateTime.UtcNow;
            if (generation != snapshotGeneration && generation != failedGeneration) return;
            generation++;
            error = null;
            Status();
        }
    }

    void Track(RhinoObject obj, Guid id)
    {
        translations.Remove(id);
        if (obj?.IsInstanceDefinitionGeometry == true) definitionMembers.Add(id);
        Dirty(id);
    }

    void OnObject(object sender, RhinoObjectEventArgs e)
    {
        var owner = e.TheObject?.Document ?? sender as RhinoDoc;
        if (Owns(owner) || (owner == null && BoundActive())) Track(e.TheObject, e.ObjectId);
    }
    void OnReplace(object sender, RhinoReplaceObjectEventArgs e) { if (Owns(e.Document)) Track(e.OldRhinoObject ?? e.NewRhinoObject, e.ObjectId); }
    void OnAttributes(object sender, RhinoModifyObjectAttributesEventArgs e) { if (Owns(e.Document)) Track(e.RhinoObject, e.RhinoObject.Id); }
    void OnBeforeTransform(object sender, RhinoTransformObjectsEventArgs e)
    {
        if (!BoundActive()) return;
        var x = e.Transform;
        bool translation = !e.ObjectsWillBeCopied && e.GripCount == 0 && e.GripOwnerCount == 0 &&
            x.M00 == 1 && x.M11 == 1 && x.M22 == 1 && x.M33 == 1 &&
            x.M01 == 0 && x.M02 == 0 && x.M10 == 0 && x.M12 == 0 &&
            x.M20 == 0 && x.M21 == 0 && x.M30 == 0 && x.M31 == 0 && x.M32 == 0;
        var moves = new List<MoveCandidate>();
        foreach (var obj in e.Objects ?? Array.Empty<RhinoObject>())
        {
            if (translation && !forceFull && publishedGeneration > 0 && !changedObjects.Contains(obj.Id) &&
                !obj.IsInstanceDefinitionGeometry && !obj.IsHidden)
            {
                // Compare with the actual post-transform object before using the cached geometry.
                try
                {
                    using var duplicate = obj.Geometry.Duplicate();
                    if (duplicate != null && duplicate.Transform(x))
                        moves.Add(new MoveCandidate(obj.Id, duplicate.DataCRC(0),
                            obj.Attributes.ToJSON(new SerializationOptions { RhinoVersion = 8 }),
                            new double[] { x.M03, x.M13, x.M23 }));
                }
                catch (Exception) { /* The ordinary per-root geometry path is still available. */ }
            }
            Track(obj, obj.Id);
        }
        if (moves.Count > 0) pendingMoves[e.TransformEventId] = moves;
        foreach (var obj in e.GripOwners ?? Array.Empty<RhinoObject>()) Track(obj, obj.Id);
    }
    void OnTransform(object sender, RhinoAfterTransformObjectsEventArgs e)
    {
        if (!BoundActive()) return;
        if (pendingMoves.Remove(e.TransformEventId, out var moves))
        {
            foreach (var move in moves)
            {
                var obj = doc.Objects.FindId(move.Id);
                try
                {
                    if (obj != null && obj.Geometry.DataCRC(0) == move.Crc &&
                        obj.Attributes.ToJSON(new SerializationOptions { RhinoVersion = 8 }) == move.Attributes)
                        translations[move.Id] = move;
                }
                catch (Exception) { }
            }
        }
        Dirty();
    }
    void OnLayer(object sender, LayerTableEventArgs e)
    {
        if (Owns(e.Document) && e.EventType != LayerTableEventType.Current && e.EventType != LayerTableEventType.Sorted)
        {
            changedLayers.Add(e.LayerIndex);
            Dirty();
        }
    }
    void OnDefinition(object sender, InstanceDefinitionTableEventArgs e)
    {
        if (!Owns(e.Document)) return;
        changedDefinitions.Add(e.InstanceDefinitionIndex);
        Dirty();
    }
    void OnUndoRedo(object sender, UndoRedoEventArgs e)
    {
        if (BoundActive() && (e.IsEndUndo || e.IsEndRedo)) Dirty();
    }
    static readonly HashSet<string> appearanceCommands = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "Hide", "Show", "ShowSelected", "Isolate", "Unisolate", "HideLayers", "ShowLayers",
        "SetObjectDisplayMode", "SetObjectColor", "BlockEdit", "BlockManager",
    };
    void OnCommandEnded(object sender, CommandEventArgs e)
    {
        if (e.DocumentRuntimeSerialNumber != serial) return;
        pendingMoves.Clear();
        if (e.CommandResult == Result.Success && appearanceCommands.Contains(e.CommandEnglishName)) Dirty();
    }

    public void MarkEdited() => Dirty();
    public void MarkEditedIds(Guid[] ids) { foreach (var id in ids) Track(doc.Objects.FindId(id), id); }

    void OnActiveDocument(object sender, DocumentEventArgs e)
    {
        if (!Owns(e.Document)) Disconnect(false);
    }
    void OnCloseDocument(object sender, DocumentEventArgs e)
    {
        if (e.DocumentSerialNumber == serial) Disconnect(true);
    }
    void Disconnect(bool documentClosed)
    {
        lock (gate)
        {
            if (!connected && (!documentClosed || closed)) return;
            connected = false;
            closed |= documentClosed;
            Status();
        }
    }

    void ApplyControl()
    {
        using var control = ReadJson("control.json");
        if (control == null || control.RootElement.GetProperty("bindingId").GetString() != BindingId) return;
        var request = control.RootElement;
        var nonce = request.GetProperty("nonce").GetInt64();
        if (nonce == controlNonce) return;
        controlNonce = nonce;
        var mode = request.GetProperty("mode").GetString();
        paused = mode == "paused";
        if (mode == "file")
        {
            connected = false;
            Status();
            return;
        }
        if (mode == "running")
        {
            if (!connected && BoundActive())
            {
                connected = true;
                generation++;
                forceFull = true;
                lastEdit = DateTime.UtcNow;
            }
            if (failedGeneration == generation) generation++;
            error = null;
        }
        Status();
    }

    void CheckAcknowledgement()
    {
        if (!awaitingAck) return;
        using var ack = ReadJson("ack.json");
        if (ack == null) return;
        var received = ack.RootElement;
        if (received.GetProperty("bindingId").GetString() != BindingId ||
            received.GetProperty("generation").GetInt64() != snapshotGeneration) return;
        awaitingAck = false;
        var result = received.GetProperty("result").GetString();
        if (result == "success")
        {
            publishedGeneration = snapshotGeneration;
            translations.Clear();
            if (generation == snapshotGeneration)
            {
                changedObjects.Clear();
                changedLayers.Clear();
                changedDefinitions.Clear();
                definitionMembers.Clear();
                forceFull = false;
            }
            // If edits arrived while converting, conservatively retain all touched IDs.
        }
        else if (result == "failed" && generation == snapshotGeneration)
        {
            failedGeneration = generation;
            error = received.GetProperty("error").GetString();
        }
        else if (result == "full" || result == "discarded")
        {
            forceFull |= result == "full";
            if (generation == snapshotGeneration) generation++;
        }
        Status();
    }

    void OnIdle(object sender, EventArgs e)
    {
        var now = DateTime.UtcNow;
        if (now < nextPoll) return;
        nextPoll = now.AddMilliseconds(250);
        lock (gate)
        {
            if (disposed) return;
            if (connected && !BoundActive()) Disconnect(false);
            ApplyControl();
            CheckAcknowledgement();
            if (!connected || paused || awaitingAck || capturing || generation == snapshotGeneration ||
                generation == failedGeneration || now - lastEdit < TimeSpan.FromMilliseconds(350) ||
                Command.InCommand()) return;
            capturing = true;
            Status();
        }
        Capture();
    }

    void Capture()
    {
        long revision = generation;
        var filename = "snapshot-" + revision + ".3dm";
        var pending = System.IO.Path.Combine(snapshots, "pending-" + revision + ".3dm");
        var final = System.IO.Path.Combine(snapshots, filename);
        bool modified = doc.Modified;
        var clock = Stopwatch.StartNew();
        try
        {
            bool deltaReady = false;
            if (!forceFull && publishedGeneration > 0)
            {
                try { deltaReady = TryDelta(revision); }
                catch (Exception) { forceFull = true; }
            }
            if (deltaReady)
            {
                lock (gate)
                {
                    snapshotKind = "delta";
                    snapshotGeneration = revision;
                    snapshotFile = "delta-" + revision + ".json";
                    awaitingAck = true;
                    error = null;
                }
                return;
            }
            foreach (var id in changedObjects)
            {
                var obj = doc.Objects.FindId(id);
                if (obj == null || obj.IsHidden || (obj.Geometry is not Brep && obj.Geometry is not Extrusion)) continue;
                if ((obj.GetMeshes(MeshType.Render)?.Length ?? 0) == 0)
                    obj.CreateMeshes(MeshType.Render, obj.GetRenderMeshParameters(), false);
            }
            using var options = new FileWriteOptions
            {
                IncludeRenderMeshes = true, UpdateDocumentPath = false, IncludePreviewImage = false,
                SuppressDialogBoxes = true, SuppressAllInput = true
            };
            if (!doc.Write3dmFile(pending, options)) throw new IOException("Rhino 无法生成预览快照");
            File.Move(pending, final, true);
            lock (gate)
            {
                snapshotGeneration = revision;
                snapshotFile = filename;
                snapshotKind = "full";
                awaitingAck = true;
                error = null;
            }
        }
        catch (Exception ex)
        {
            lock (gate) { failedGeneration = revision; error = ex.Message; }
        }
        finally
        {
            if (doc.Modified != modified) doc.Modified = modified;
            try { if (File.Exists(pending)) File.Delete(pending); }
            catch (IOException) { } catch (UnauthorizedAccessException) { }
            lock (gate) { captureMilliseconds = clock.ElapsedMilliseconds; capturing = false; Status(); }
        }
    }

    // Only walk the whole document for dependency changes such as layers or shared definitions.
    bool TryDelta(long revision)
    {
        if (changedObjects.Count + changedLayers.Count + changedDefinitions.Count == 0) return false;
        var layers = doc.Layers.Where(layer => !layer.IsDeleted).ToList();
        var byIndex = layers.ToDictionary(layer => layer.Index);
        var byId = layers.ToDictionary(layer => layer.Id);
        var definitions = new HashSet<int>(changedDefinitions);
        if (definitionMembers.Count != 0)
        {
            var found = new HashSet<Guid>();
            foreach (var definition in doc.InstanceDefinitions)
            {
                if (definition.IsDeleted) continue;
                foreach (var member in definition.GetObjects())
                    if (definitionMembers.Contains(member.Id)) { definitions.Add(definition.Index); found.Add(member.Id); }
            }
            if (!definitionMembers.IsSubsetOf(found) && changedDefinitions.Count == 0) return false;
        }
        bool LayerAffected(int index)
        {
            var seen = new HashSet<Guid>();
            for (var layer = byIndex.GetValueOrDefault(index); layer != null && seen.Add(layer.Id);
                 layer = byId.GetValueOrDefault(layer.ParentLayerId))
                if (changedLayers.Contains(layer.Index)) return true;
            return false;
        }
        bool Affected(RhinoObject obj, HashSet<int> trail)
        {
            if (LayerAffected(obj.Attributes.LayerIndex)) return true;
            if (obj is not InstanceObject instance) return false;
            var definition = instance.InstanceDefinition;
            if (definition == null) return false;
            if (definitions.Contains(definition.Index)) return true;
            if (!trail.Add(definition.Index)) return false;
            var affected = definition.GetObjects().Any(child => Affected(child, trail));
            trail.Remove(definition.Index);
            return affected;
        }
        var ids = new HashSet<Guid>(changedObjects.Where(id => !definitionMembers.Contains(id)));
        if (changedLayers.Count != 0 || definitions.Count != 0)
        {
            var settings = new ObjectEnumeratorSettings {
                NormalObjects = true, LockedObjects = true, HiddenObjects = true,
                ActiveObjects = true, ReferenceObjects = true, IdefObjects = false
            };
            foreach (var obj in doc.Objects.GetObjectList(settings))
                if (Affected(obj, new HashSet<int>())) ids.Add(obj.Id);
        }
        if (ids.Count == 0 || ids.Count > 2500) return false;

        bool Visible(RhinoObject obj)
        {
            if (obj.IsHidden) return false;
            var seen = new HashSet<Guid>();
            for (var layer = byIndex.GetValueOrDefault(obj.Attributes.LayerIndex);
                 layer != null && seen.Add(layer.Id); layer = byId.GetValueOrDefault(layer.ParentLayerId))
                if (!layer.IsVisible) return false;
            return true;
        }
        int[] Color(RhinoObject obj, int[] parent)
        {
            var attrs = obj.Attributes;
            if (attrs.ColorSource == ObjectColorSource.ColorFromParent && parent != null) return parent;
            var layer = byIndex.GetValueOrDefault(attrs.LayerIndex);
            var fromLayer = attrs.ColorSource == ObjectColorSource.ColorFromLayer || attrs.ColorSource == ObjectColorSource.ColorFromParent;
            var color = fromLayer && layer != null ? layer.Color : attrs.ObjectColor;
            return new int[] { color.R, color.G, color.B };
        }
        var geometry = new Dictionary<string, JsonElement>();
        var roots = new Dictionary<string, object>();
        var moves = new Dictionary<string, object>();
        var options = new SerializationOptions { RhinoVersion = 8, WriteRenderMeshes = true, WriteAnalysisMeshes = false };
        void Flatten(RhinoObject obj, Transform transform, int[] parent, HashSet<int> trail, List<object> leaves)
        {
            if (!Visible(obj)) return;
            var color = Color(obj, parent);
            if (obj is InstanceObject instance)
            {
                var definition = instance.InstanceDefinition;
                if (definition == null || !trail.Add(definition.Index))
                    throw new InvalidOperationException("无法解析增量块定义");
                foreach (var child in definition.GetObjects())
                    Flatten(child, transform * instance.InstanceXform, color, trail, leaves);
                trail.Remove(definition.Index);
                return;
            }
            string id = obj.Id.ToString();
            if (!geometry.ContainsKey(id))
            {
                if ((obj.Geometry is Brep || obj.Geometry is Extrusion) && (obj.GetMeshes(MeshType.Render)?.Length ?? 0) == 0)
                    obj.CreateMeshes(MeshType.Render, obj.GetRenderMeshParameters(), false);
                using var encoded = JsonDocument.Parse(obj.Geometry.ToJSON(options));
                geometry[id] = encoded.RootElement.Clone();
            }
            leaves.Add(new { id, color, transform = new double[] {
                transform.M00, transform.M01, transform.M02, transform.M03,
                transform.M10, transform.M11, transform.M12, transform.M13,
                transform.M20, transform.M21, transform.M22, transform.M23,
                transform.M30, transform.M31, transform.M32, transform.M33 } });
        }
        foreach (var id in ids)
        {
            var obj = doc.Objects.FindId(id);
            if (obj == null || obj.IsInstanceDefinitionGeometry || !Visible(obj)) continue;
            if (changedLayers.Count == 0 && definitions.Count == 0 &&
                translations.TryGetValue(id, out var move) && obj.Geometry.DataCRC(0) == move.Crc)
            {
                moves[id.ToString()] = new { offset = move.Offset, crc = move.Crc };
                continue;
            }
            var leaves = new List<object>();
            Flatten(obj, Transform.Identity, null, new HashSet<int>(), leaves);
            var layer = byIndex.GetValueOrDefault(obj.Attributes.LayerIndex);
            roots[id.ToString()] = new {
                name = string.IsNullOrEmpty(obj.Name) ? (layer?.Name ?? "未命名构件") : obj.Name,
                color = Color(obj, null), layer = layer?.FullPath ?? "", kind = obj.Geometry.GetType().Name,
                crc = obj.Geometry.DataCRC(0), leaves
            };
        }
        WriteJson(System.IO.Path.Combine(snapshots, "delta-" + revision + ".json"), new {
            bindingId = BindingId, generation = revision, baseGeneration = publishedGeneration,
            ids = ids.Select(id => id.ToString()).ToArray(),
            unit = "UnitSystem." + doc.ModelUnitSystem, roots, geometry, moves
        });
        return true;
    }

    public void Dispose()
    {
        lock (gate)
        {
            disposed = true;
            connected = false;
            Status();
        }
        heartbeat?.Dispose();
        RhinoDoc.AddRhinoObject -= OnObject;
        RhinoDoc.DeleteRhinoObject -= OnObject;
        RhinoDoc.UndeleteRhinoObject -= OnObject;
        RhinoDoc.ReplaceRhinoObject -= OnReplace;
        RhinoDoc.ModifyObjectAttributes -= OnAttributes;
        RhinoDoc.BeforeTransformObjects -= OnBeforeTransform;
        RhinoDoc.AfterTransformObjects -= OnTransform;
        RhinoDoc.LayerTableEvent -= OnLayer;
        RhinoDoc.InstanceDefinitionTableEvent -= OnDefinition;
        RhinoDoc.ActiveDocumentChanged -= OnActiveDocument;
        RhinoDoc.CloseDocument -= OnCloseDocument;
        Command.UndoRedo -= OnUndoRedo;
        Command.EndCommand -= OnCommandEnded;
        RhinoApp.Idle -= OnIdle;
    }
}
