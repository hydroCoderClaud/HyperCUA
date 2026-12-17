using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows.Automation;

namespace HyperCUA.Windows;

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    private static readonly Dictionary<int, string> ProcessIdentities = [];
    private static readonly Dictionary<string, AppLaunchTarget> AppLaunchTargets = [];
    private static readonly Dictionary<string, Snapshot> Snapshots = [];
    private static readonly Dictionary<string, ScreenshotMap> ScreenshotMaps = [];
    private static readonly object StateLock = new();

    private static async Task<int> Main()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        Windows.SetProcessDpiAware();
        AutomationApartment.Start();
        Write(new { type = "ready", protocol = 1 });

        string? line;
        while ((line = await Console.In.ReadLineAsync()) is not null)
        {
            if (line.Length > 1_048_576)
            {
                Write(new { id = "", error = new { code = "REQUEST_TOO_LARGE", message = "The native request exceeded one MiB." } });
                continue;
            }

            string? id = null;
            try
            {
                using var document = JsonDocument.Parse(line);
                var request = document.RootElement;
                id = request.GetProperty("id").GetString();
                var method = request.GetProperty("method").GetString() ?? "";
                var parameters = request.GetProperty("params");
                var result = Dispatch(method, parameters);
                Write(new { id, result });
            }
            catch (NativeFailure error)
            {
                Write(new { id, error = new { code = error.Code, message = error.Message } });
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error);
                Write(new { id, error = new { code = "NATIVE_ERROR", message = error.GetBaseException().Message } });
            }
        }

        return 0;
    }

    private static object Dispatch(string method, JsonElement parameters)
    {
        return method switch
        {
            "getStatus" => GetStatus(),
            "listApps" => ListApps(),
            "searchApps" => SearchApps(parameters),
            "launchApp" => LaunchApp(parameters),
            "grantDesktopAccess" => GrantDesktopAccess(),
            "listWindows" => ListWindows(RequiredString(parameters, "appId")),
            "activateApp" => ActivateApp(parameters),
            "getAccessibilityTree" => AutomationApartment.Run(() => GetAccessibilityTree(parameters)),
            "getScreenshot" => GetScreenshot(parameters),
            "invoke" => AutomationApartment.Run(() => Invoke(parameters)),
            "setValue" => AutomationApartment.Run(() => SetValue(parameters)),
            "click" => Click(parameters),
            "typeText" => TypeText(parameters),
            "pressKey" => PressKey(parameters),
            _ => throw new NativeFailure("UNSUPPORTED", $"Unknown native operation '{method}'."),
        };
    }

    private static object GetStatus()
    {
        var interactive = Windows.HasInteractiveDesktop();
        return new
        {
            ready = interactive,
            accessibility = interactive ? "unknown" : "denied",
            interactiveDesktop = interactive,
        };
    }

    private static object[] ListApps()
    {
        var found = new Dictionary<int, (string Name, string Identity)>();
        Windows.EnumWindows((window, _) =>
        {
            if (!Windows.IsWindowVisible(window)) return true;
            var title = Windows.WindowTitle(window);
            if (string.IsNullOrWhiteSpace(title)) return true;
            Windows.GetWindowThreadProcessId(window, out var processId);
            if (processId == 0 || processId > int.MaxValue) return true;
            try
            {
                using var process = Process.GetProcessById((int)processId);
                var path = process.MainModule?.FileName;
                var startTime = process.StartTime.ToUniversalTime().ToFileTimeUtc();
                if (string.IsNullOrWhiteSpace(path)) return true;
                var identity = $"windows:exe:{Path.GetFullPath(path).ToLowerInvariant()}|start:{startTime}";
                found[(int)processId] = (process.ProcessName, identity);
                lock (StateLock)
                {
                    var appId = processId.ToString();
                    if (ProcessIdentities.TryGetValue((int)processId, out var previous) && previous != identity)
                    {
                        foreach (var snapshot in Snapshots.Where(pair => pair.Value.AppId == appId).Select(pair => pair.Key).ToArray()) Snapshots.Remove(snapshot);
                        foreach (var map in ScreenshotMaps.Keys.Where(key => key.StartsWith($"{appId}:", StringComparison.Ordinal)).ToArray()) ScreenshotMaps.Remove(map);
                    }
                    ProcessIdentities[(int)processId] = identity;
                }
            }
            catch { }
            return true;
        }, IntPtr.Zero);

        return found.OrderBy(pair => pair.Key).Select(pair => (object)new
        {
            appId = pair.Key.ToString(),
            name = pair.Value.Name,
            identity = pair.Value.Identity,
            isRunning = true,
        }).ToArray();
    }

    private static object SearchApps(JsonElement parameters)
    {
        var query = RequiredString(parameters, "query").Trim();
        var matches = new List<AppLaunchTarget>();
        var seenLaunchIds = new HashSet<string>(StringComparer.Ordinal);
        object? shell = null;
        object? folder = null;
        object? items = null;
        try
        {
            var shellType = Type.GetTypeFromProgID("Shell.Application");
            if (shellType is null) throw new NativeFailure("APP_SEARCH_UNAVAILABLE", "Windows Shell application search is unavailable.");
            shell = Activator.CreateInstance(shellType);
            if (shell is null) throw new NativeFailure("APP_SEARCH_UNAVAILABLE", "Windows Shell application search could not start.");
            dynamic shellDispatch = shell;
            folder = shellDispatch.Namespace("shell:::{4234d49b-0245-4df3-b780-3893943456e1}");
            if (folder is null) throw new NativeFailure("APP_SEARCH_UNAVAILABLE", "The Windows installed-app catalog is unavailable.");
            dynamic appFolder = folder;
            items = appFolder.Items();
            dynamic appItems = items;
            var count = (int)appItems.Count;
            for (var index = 0; index < count; index++)
            {
                object? item = null;
                try
                {
                    item = appItems.Item(index);
                    if (item is null) continue;
                    dynamic appItem = item;
                    var name = Convert.ToString(appItem.Name, CultureInfo.CurrentCulture)?.Trim() ?? "";
                    var path = Convert.ToString(appItem.Path, CultureInfo.InvariantCulture)?.Trim() ?? "";
                    if (name.Length == 0 || path.Length == 0 || name.IndexOf(query, StringComparison.CurrentCultureIgnoreCase) < 0) continue;
                    var launchId = LaunchId(path);
                    if (!seenLaunchIds.Add(launchId)) continue;
                    var target = new AppLaunchTarget(launchId, name, path);
                    matches.Add(target);
                    lock (StateLock) AppLaunchTargets[launchId] = target;
                }
                catch (COMException)
                {
                    // Individual shell entries can disappear while the catalog is being read.
                }
                finally
                {
                    ReleaseComObject(item);
                }
            }
        }
        catch (NativeFailure)
        {
            throw;
        }
        catch (Exception error)
        {
            throw new NativeFailure("APP_SEARCH_FAILED", $"Windows could not search installed applications: {error.GetBaseException().Message}");
        }
        finally
        {
            ReleaseComObject(items);
            ReleaseComObject(folder);
            ReleaseComObject(shell);
        }

        var ordered = matches.OrderBy(app => app.Name, StringComparer.CurrentCultureIgnoreCase).ToArray();
        return new
        {
            apps = ordered.Take(50).Select(app => new { launchId = app.LaunchId, name = app.Name }).ToArray(),
            truncated = ordered.Length > 50,
        };
    }

    private static object LaunchApp(JsonElement parameters)
    {
        RequireInteractiveDesktop();
        var launchId = RequiredString(parameters, "launchId");
        AppLaunchTarget target;
        lock (StateLock)
        {
            if (!AppLaunchTargets.TryGetValue(launchId, out target!))
                throw new NativeFailure("APP_NOT_SEARCHED", "Search the installed application catalog before launching an application.");
        }

        object? shell = null;
        object? folder = null;
        object? items = null;
        try
        {
            var shellType = Type.GetTypeFromProgID("Shell.Application");
            if (shellType is null) throw new NativeFailure("APP_LAUNCH_UNAVAILABLE", "Windows Shell application activation is unavailable.");
            shell = Activator.CreateInstance(shellType);
            if (shell is null) throw new NativeFailure("APP_LAUNCH_UNAVAILABLE", "Windows Shell application activation could not start.");
            dynamic shellDispatch = shell;
            folder = shellDispatch.Namespace("shell:::{4234d49b-0245-4df3-b780-3893943456e1}");
            if (folder is null) throw new NativeFailure("APP_LAUNCH_UNAVAILABLE", "The Windows installed-app catalog is unavailable.");
            dynamic appFolder = folder;
            items = appFolder.Items();
            dynamic appItems = items;
            var count = (int)appItems.Count;
            for (var index = 0; index < count; index++)
            {
                object? item = null;
                try
                {
                    item = appItems.Item(index);
                    if (item is null) continue;
                    dynamic appItem = item;
                    var path = Convert.ToString(appItem.Path, CultureInfo.InvariantCulture)?.Trim() ?? "";
                    if (!string.Equals(path, target.Path, StringComparison.OrdinalIgnoreCase)) continue;
                    appItem.InvokeVerb();
                    return new { dispatched = true, message = $"Started {target.Name}." };
                }
                catch (COMException error)
                {
                    throw new NativeFailure("APP_LAUNCH_FAILED", $"Windows could not start {target.Name}: {error.GetBaseException().Message}");
                }
                finally
                {
                    ReleaseComObject(item);
                }
            }
        }
        catch (NativeFailure)
        {
            throw;
        }
        catch (Exception error)
        {
            throw new NativeFailure("APP_LAUNCH_FAILED", $"Windows could not start {target.Name}: {error.GetBaseException().Message}");
        }
        finally
        {
            ReleaseComObject(items);
            ReleaseComObject(folder);
            ReleaseComObject(shell);
        }

        lock (StateLock) AppLaunchTargets.Remove(launchId);
        throw new NativeFailure("APP_CATALOG_STALE", "The selected application is no longer registered with Windows. Search again.");
    }

    private static string LaunchId(string shellPath)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(shellPath));
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    private static void ReleaseComObject(object? value)
    {
        if (value is not null && Marshal.IsComObject(value)) Marshal.ReleaseComObject(value);
    }

    private static object GrantDesktopAccess()
    {
        RequireInteractiveDesktop();
        var (caption, message) = DesktopAccessPrompt();
        var result = Windows.MessageBox(IntPtr.Zero,
            message,
            caption,
            Windows.MB_YESNO | Windows.MB_ICONWARNING | Windows.MB_DEFBUTTON2 | Windows.MB_SETFOREGROUND | Windows.MB_TOPMOST);
        if (result != Windows.IDYES) throw new NativeFailure("DESKTOP_ACCESS_DENIED", "The user denied local desktop access.");
        return new { granted = true };
    }

    private static (string Caption, string Message) DesktopAccessPrompt()
    {
        var culture = CultureInfo.CurrentUICulture;
        if (culture.TwoLetterISOLanguageName != "zh")
        {
            return (
                "HyperCUA desktop access",
                "Allow this MCP connection to observe and operate applications on this desktop?\n\nThis approval covers all applications and lasts only until the MCP connection closes.");
        }

        var isTraditionalChinese = culture.Name.Contains("Hant", StringComparison.OrdinalIgnoreCase)
            || culture.Name.EndsWith("-TW", StringComparison.OrdinalIgnoreCase)
            || culture.Name.EndsWith("-HK", StringComparison.OrdinalIgnoreCase)
            || culture.Name.EndsWith("-MO", StringComparison.OrdinalIgnoreCase);
        return isTraditionalChinese
            ? (
                "HyperCUA 桌面存取",
                "允許此 MCP 連線查看並操作此桌面上的應用程式嗎？\n\n此授權涵蓋所有應用程式，並在 MCP 連線結束時失效。")
            : (
                "HyperCUA 桌面访问",
                "允许此 MCP 连接查看并操作此桌面上的应用吗？\n\n此授权涵盖所有应用，并在 MCP 连接结束时失效。");
    }

    private static object[] ListWindows(string appId)
    {
        var processId = ParseProcessId(appId);
        ValidateProcess(processId);
        var windows = new List<object>();
        Windows.EnumWindows((window, _) =>
        {
            Windows.GetWindowThreadProcessId(window, out var ownerProcessId);
            if (ownerProcessId != (uint)processId || !Windows.IsWindowVisible(window)) return true;
            if (!Windows.GetWindowRect(window, out var bounds)) return true;
            windows.Add(new
            {
                windowId = Windows.HandleId(window),
                title = Windows.WindowTitle(window),
                x = bounds.Left,
                y = bounds.Top,
                width = Math.Max(0, bounds.Right - bounds.Left),
                height = Math.Max(0, bounds.Bottom - bounds.Top),
            });
            return true;
        }, IntPtr.Zero);
        return windows.ToArray();
    }

    private static object ActivateApp(JsonElement parameters)
    {
        RequireInteractiveDesktop();
        var appId = RequiredString(parameters, "appId");
        var processId = ParseProcessId(appId);
        ValidateProcess(processId);
        var window = parameters.TryGetProperty("windowId", out var requestedWindow)
            ? Windows.ParseHandle(requestedWindow.GetString() ?? "")
            : Windows.MainWindow(processId);
        ValidateWindow(window, processId);
        var activated = Windows.ActivateWindow(window);
        if (activated)
        {
            activated = Windows.GetForegroundWindow() == window;
        }
        if (activated) return new { dispatched = true };
        return new
        {
            dispatched = false,
            message = "Windows kept another application in the foreground. Ask the user to activate the selected application before input.",
        };
    }

    private static object GetAccessibilityTree(JsonElement parameters)
    {
        RequireInteractiveDesktop();
        var appId = RequiredString(parameters, "appId");
        var processId = ParseProcessId(appId);
        ValidateProcess(processId);
        var window = parameters.TryGetProperty("windowId", out var requestedWindow)
            ? Windows.ParseHandle(requestedWindow.GetString() ?? "")
            : Windows.MainWindow(processId);
        ValidateWindow(window, processId);
        if (!Windows.GetWindowRect(window, out var bounds)) throw new NativeFailure("WINDOW_UNAVAILABLE", "The selected window has no available geometry.");
        var maxElements = OptionalInt(parameters, "maxElements", 1000, 1, 5000);
        var maxDepth = OptionalInt(parameters, "maxDepth", 25, 1, 50);
        lock (StateLock)
        {
            foreach (var old in Snapshots.Where(pair => pair.Value.AppId == appId && pair.Value.WindowId == Windows.HandleId(window)).Select(pair => pair.Key).ToArray())
                Snapshots.Remove(old);
        }
        var snapshotId = Guid.NewGuid().ToString("N");
        var snapshot = new Snapshot(appId, Windows.HandleId(window));
        var elements = new List<object>();
        var count = 0;
        var truncated = false;
        var root = AutomationElement.FromHandle(window);
        var walker = TreeWalker.ControlViewWalker;
        var child = walker.GetFirstChild(root);
        while (child is not null)
        {
            elements.Add(ReadElement(child, 1, maxDepth, maxElements, ref count, ref truncated, snapshot, walker));
            child = walker.GetNextSibling(child);
            if (count >= maxElements) { truncated = true; break; }
        }

        if (!Windows.GetWindowRect(window, out var currentBounds)
            || currentBounds.Left != bounds.Left || currentBounds.Top != bounds.Top
            || currentBounds.Right != bounds.Right || currentBounds.Bottom != bounds.Bottom)
            throw new NativeFailure("WINDOW_CHANGED", "The window moved or resized during accessibility observation.");

        lock (StateLock) Snapshots[snapshotId] = snapshot;
        return new { appId, windowId = Windows.HandleId(window), snapshotId, truncated, elements };
    }

    private static object ReadElement(AutomationElement element, int depth, int maxDepth, int maxElements,
        ref int count, ref bool truncated, Snapshot snapshot, TreeWalker walker)
    {
        count++;
        var elementId = Guid.NewGuid().ToString("N");
        snapshot.Elements[elementId] = element;
        var current = element.Current;
        var actions = AvailableActions(element);
        var bounds = current.BoundingRectangle;
        string? value = null;
        try
        {
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out var valuePattern)) value = ((ValuePattern)valuePattern).Current.Value;
        }
        catch { }

        var children = new List<object>();
        if (depth < maxDepth && count < maxElements)
        {
            var child = walker.GetFirstChild(element);
            while (child is not null && count < maxElements)
            {
                try { children.Add(ReadElement(child, depth + 1, maxDepth, maxElements, ref count, ref truncated, snapshot, walker)); }
                catch (ElementNotAvailableException) { }
                child = walker.GetNextSibling(child);
            }
            if (child is not null) truncated = true;
        }
        else if (walker.GetFirstChild(element) is not null) truncated = true;

        return new
        {
            elementId,
            role = current.ControlType.ProgrammaticName,
            name = current.Name,
            value,
            enabled = current.IsEnabled,
            actions,
            bounds = bounds.IsEmpty ? null : new { x = bounds.X, y = bounds.Y, width = bounds.Width, height = bounds.Height },
            children,
        };
    }

    private static string[] AvailableActions(AutomationElement element)
    {
        var actions = new List<string>();
        foreach (var (pattern, name) in new (AutomationPattern Pattern, string Name)[]
        {
            (InvokePattern.Pattern, "invoke"), (TogglePattern.Pattern, "toggle"),
            (SelectionItemPattern.Pattern, "select"), (ExpandCollapsePattern.Pattern, "expandCollapse"),
            (ValuePattern.Pattern, "setValue"),
        })
        {
            try { if (element.TryGetCurrentPattern(pattern, out _)) actions.Add(name); }
            catch { }
        }
        return actions.ToArray();
    }

    private static object GetScreenshot(JsonElement parameters)
    {
        RequireInteractiveDesktop();
        var appId = RequiredString(parameters, "appId");
        var processId = ParseProcessId(appId);
        ValidateProcess(processId);
        var window = Windows.ParseHandle(RequiredString(parameters, "windowId"));
        ValidateWindow(window, processId);
        if (!Windows.GetWindowRect(window, out var bounds)) throw new NativeFailure("WINDOW_UNAVAILABLE", "The selected window is no longer available.");
        var width = bounds.Right - bounds.Left;
        var height = bounds.Bottom - bounds.Top;
        if (width <= 0 || height <= 0) throw new NativeFailure("WINDOW_UNAVAILABLE", "The selected window has no visible area.");

        using var capture = new Bitmap(width, height, PixelFormat.Format24bppRgb);
        using (var graphics = Graphics.FromImage(capture))
        {
            bool captured;
            var hdc = graphics.GetHdc();
            try { captured = Windows.PrintWindow(window, hdc, 2); }
            finally { graphics.ReleaseHdc(hdc); }
            if (!captured) graphics.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, new Size(width, height));
        }
        if (!Windows.GetWindowRect(window, out var afterCapture)
            || bounds.Left != afterCapture.Left || bounds.Top != afterCapture.Top
            || width != afterCapture.Right - afterCapture.Left || height != afterCapture.Bottom - afterCapture.Top)
            throw new NativeFailure("WINDOW_CHANGED", "The window moved or resized during screenshot capture.");

        var maxLongEdge = OptionalInt(parameters, "maxLongEdge", 2048, 128, 4096);
        var maxBytes = OptionalInt(parameters, "maxBytes", 2_097_152, 16_384, 8_388_608);
        var scale = Math.Min(1d, (double)maxLongEdge / Math.Max(width, height));
        byte[] encoded;
        Bitmap finalImage = capture;
        while (true)
        {
            if (!ReferenceEquals(finalImage, capture)) finalImage.Dispose();
            var scaledWidth = Math.Max(1, (int)Math.Round(width * scale));
            var scaledHeight = Math.Max(1, (int)Math.Round(height * scale));
            finalImage = new Bitmap(scaledWidth, scaledHeight, PixelFormat.Format24bppRgb);
            using (var graphics = Graphics.FromImage(finalImage)) graphics.DrawImage(capture, 0, 0, scaledWidth, scaledHeight);
            using var stream = new MemoryStream();
            finalImage.Save(stream, ImageFormat.Png);
            encoded = stream.ToArray();
            if (encoded.Length <= maxBytes) break;
            if (scale <= 0.125) { finalImage.Dispose(); throw new NativeFailure("SCREENSHOT_TOO_LARGE", "Screenshot cannot fit the configured byte limit."); }
            scale *= 0.8;
        }

        var result = new { appId, windowId = Windows.HandleId(window), mimeType = "image/png", data = Convert.ToBase64String(encoded), width = finalImage.Width, height = finalImage.Height };
        var snapshotId = Guid.NewGuid().ToString("N");
        lock (StateLock)
        {
            var mapKey = ScreenshotMapKey(appId, result.windowId);
            ScreenshotMaps[mapKey] = new ScreenshotMap(snapshotId, result.width, result.height, width, height);
        }
        finalImage.Dispose();
        return new { result.appId, result.windowId, snapshotId, result.mimeType, result.data, result.width, result.height };
    }

    private static object Invoke(JsonElement parameters)
    {
        RequireInteractiveDesktop();
        var appId = RequiredString(parameters, "appId");
        ValidateProcess(ParseProcessId(appId));
        var requestedWindowId = parameters.TryGetProperty("windowId", out var windowValue) ? windowValue.GetString() : null;
        var snapshotId = RequiredString(parameters, "snapshotId");
        var elementId = RequiredString(parameters, "elementId");
        var target = SnapshotElement(appId, snapshotId, elementId);
        if (requestedWindowId is not null && requestedWindowId != target.WindowId)
            throw new NativeFailure("STALE_SNAPSHOT", "The element belongs to another window; read fresh state before invoking it.");
        ValidateWindow(Windows.ParseHandle(target.WindowId), ParseProcessId(appId));
        var element = target.Element;
        if (element.TryGetCurrentPattern(InvokePattern.Pattern, out var invoke)) ((InvokePattern)invoke).Invoke();
        else if (element.TryGetCurrentPattern(TogglePattern.Pattern, out var toggle)) ((TogglePattern)toggle).Toggle();
        else if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var select)) ((SelectionItemPattern)select).Select();
        else if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out var expand)) ((ExpandCollapsePattern)expand).Expand();
        else throw new NativeFailure("ACTION_UNAVAILABLE", "The element has no supported default accessibility action.");
        return new { dispatched = true };
    }

    private static object SetValue(JsonElement parameters)
    {
        RequireInteractiveDesktop();
        var appId = RequiredString(parameters, "appId");
        ValidateProcess(ParseProcessId(appId));
        var snapshotId = RequiredString(parameters, "snapshotId");
        var elementId = RequiredString(parameters, "elementId");
        var value = RequiredStringAllowEmpty(parameters, "value");
        if (value.Length > 20_000) throw new NativeFailure("INVALID_ARGUMENT", "The value exceeds 20,000 characters.");
        var target = SnapshotElement(appId, snapshotId, elementId);
        if (parameters.TryGetProperty("windowId", out var requestedWindow)
            && requestedWindow.GetString() != target.WindowId)
            throw new NativeFailure("STALE_SNAPSHOT", "The element belongs to another window; read fresh state before setting it.");
        ValidateWindow(Windows.ParseHandle(target.WindowId), ParseProcessId(appId));
        if (!target.Element.TryGetCurrentPattern(ValuePattern.Pattern, out var valuePattern))
            throw new NativeFailure("ACTION_UNAVAILABLE", "The element does not support setting a value.");
        if (((ValuePattern)valuePattern).Current.IsReadOnly)
            throw new NativeFailure("ACTION_UNAVAILABLE", "The element value is read-only.");
        ((ValuePattern)valuePattern).SetValue(value);
        return new { dispatched = true };
    }

    private static object Click(JsonElement parameters)
    {
        RequireInteractiveDesktop();
        var appId = RequiredString(parameters, "appId");
        var processId = ParseProcessId(appId);
        ValidateProcess(processId);
        var window = Windows.ParseHandle(RequiredString(parameters, "windowId"));
        ValidateWindow(window, processId);
        var snapshotId = RequiredString(parameters, "snapshotId");
        var x = RequiredInt(parameters, "x");
        var y = RequiredInt(parameters, "y");
        if (!Windows.GetWindowRect(window, out var bounds)) throw new NativeFailure("WINDOW_UNAVAILABLE", "The selected window is no longer available.");
        var key = ScreenshotMapKey(appId, Windows.HandleId(window));
        ScreenshotMap map;
        lock (StateLock)
        {
            if (!ScreenshotMaps.TryGetValue(key, out map!) || map.SnapshotId != snapshotId)
                throw new NativeFailure("SCREENSHOT_REQUIRED", "Take a fresh screenshot before clicking with coordinates.");
        }
        if (bounds.Right - bounds.Left != map.WindowWidth || bounds.Bottom - bounds.Top != map.WindowHeight)
            throw new NativeFailure("WINDOW_CHANGED", "The window size changed after the referenced screenshot.");
        if (x >= map.PixelWidth || y >= map.PixelHeight) throw new NativeFailure("INVALID_ARGUMENT", "Click coordinates must fall inside the referenced screenshot.");

        var screenX = bounds.Left + (int)Math.Round((double)x * (bounds.Right - bounds.Left) / map.PixelWidth);
        var screenY = bounds.Top + (int)Math.Round((double)y * (bounds.Bottom - bounds.Top) / map.PixelHeight);
        ValidateForegroundProcess(processId, OptionalWindowId(parameters));
        var point = new Windows.Point { X = screenX, Y = screenY };
        var hitWindow = Windows.GetAncestor(Windows.WindowFromPoint(point), Windows.GA_ROOT);
        if (hitWindow != window) throw new NativeFailure("WINDOW_OBSCURED", "Another window is above the selected click point.");
        Windows.SetCursorPos(screenX, screenY);
        Windows.mouse_event(Windows.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
        try { Windows.mouse_event(Windows.MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero); }
        finally { Windows.mouse_event(Windows.MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero); }
        return new { dispatched = true };
    }

    private static object TypeText(JsonElement parameters)
    {
        RequireInteractiveDesktop();
        var processId = ParseProcessId(RequiredString(parameters, "appId"));
        ValidateForegroundProcess(processId, OptionalWindowId(parameters));
        var text = RequiredString(parameters, "text");
        if (text.Length > 20_000) throw new NativeFailure("INVALID_ARGUMENT", "Text input exceeds 20,000 characters.");
        foreach (var character in text)
        {
            Windows.SendKeyboard(0, character, Windows.KEYEVENTF_UNICODE);
            try { Windows.SendKeyboard(0, character, Windows.KEYEVENTF_UNICODE | Windows.KEYEVENTF_KEYUP); }
            finally { Windows.SendKeyboard(0, character, Windows.KEYEVENTF_UNICODE | Windows.KEYEVENTF_KEYUP); }
        }
        return new { dispatched = text.Length > 0 };
    }

    private static object PressKey(JsonElement parameters)
    {
        RequireInteractiveDesktop();
        var processId = ParseProcessId(RequiredString(parameters, "appId"));
        ValidateForegroundProcess(processId, OptionalWindowId(parameters));
        var key = RequiredString(parameters, "key");
        var modifiers = parameters.TryGetProperty("modifiers", out var modifierValue)
            ? modifierValue.EnumerateArray().Select(value => value.GetString() ?? "").ToArray()
            : [];
        var modifierKeys = modifiers.Select(Windows.VirtualKey).ToArray();
        var virtualKey = Windows.VirtualKey(key);
        var pressed = new List<ushort>();
        try
        {
            foreach (var modifier in modifierKeys)
            {
                Windows.SendKeyboard((ushort)modifier, 0, 0);
                pressed.Add((ushort)modifier);
            }
            Windows.SendKeyboard((ushort)virtualKey, 0, 0);
            pressed.Add((ushort)virtualKey);
        }
        finally
        {
            foreach (var pressedKey in pressed.AsEnumerable().Reverse())
            {
                try { Windows.SendKeyboard(pressedKey, 0, Windows.KEYEVENTF_KEYUP); }
                catch { }
            }
        }
        return new { dispatched = true };
    }

    private static ElementTarget SnapshotElement(string appId, string snapshotId, string elementId)
    {
        lock (StateLock)
        {
            if (!Snapshots.TryGetValue(snapshotId, out var snapshot) || snapshot.AppId != appId || !snapshot.Elements.TryGetValue(elementId, out var element))
                throw new NativeFailure("STALE_SNAPSHOT", "Read a fresh accessibility tree before acting on an element.");
            return new ElementTarget(element, snapshot.WindowId);
        }
    }

    private static string ScreenshotMapKey(string appId, string windowId) => $"{appId}:{windowId}";

    private static void ValidateProcess(int processId)
    {
        string expected;
        lock (StateLock)
        {
            if (!ProcessIdentities.TryGetValue(processId, out expected!)) throw new NativeFailure("APP_UNAVAILABLE", "Refresh the application list before using this application id.");
        }
        var current = CurrentIdentity(processId);
        if (current != expected) throw new NativeFailure("STALE_APP", "The application process changed. Refresh the application list.");
    }

    private static string CurrentIdentity(int processId)
    {
        try
        {
            using var process = Process.GetProcessById(processId);
            var path = process.MainModule?.FileName;
            if (string.IsNullOrWhiteSpace(path)) throw new NativeFailure("APP_IDENTITY_UNAVAILABLE", "The executable path is unavailable.");
            return $"windows:exe:{Path.GetFullPath(path).ToLowerInvariant()}|start:{process.StartTime.ToUniversalTime().ToFileTimeUtc()}";
        }
        catch (NativeFailure) { throw; }
        catch { throw new NativeFailure("APP_UNAVAILABLE", "The application process is unavailable."); }
    }

    private static void ValidateWindow(IntPtr window, int processId)
    {
        Windows.GetWindowThreadProcessId(window, out var ownerProcessId);
        if (ownerProcessId != (uint)processId || !Windows.IsWindow(window)) throw new NativeFailure("WINDOW_UNAVAILABLE", "The selected window is not owned by this application or has closed.");
    }

    private static string? OptionalWindowId(JsonElement parameters) =>
        parameters.TryGetProperty("windowId", out var value) ? value.GetString() : null;

    private static void ValidateForegroundProcess(int processId, string? requestedWindowId)
    {
        var foreground = Windows.GetForegroundWindow();
        Windows.GetWindowThreadProcessId(foreground, out var foregroundProcessId);
        if (foregroundProcessId != (uint)processId) throw new NativeFailure("FOREGROUND_REQUIRED", "Bring the selected application to the foreground before typing or pressing a key.");
        if (requestedWindowId is not null && requestedWindowId != Windows.HandleId(foreground))
            throw new NativeFailure("FOREGROUND_WINDOW_REQUIRED", "Bring the selected window to the foreground before typing or pressing a key.");
    }

    private static void RequireInteractiveDesktop()
    {
        if (!Windows.HasInteractiveDesktop()) throw new NativeFailure("SESSION_LOCKED", "Unlock Windows and return to the interactive desktop before observing or sending input.");
    }

    private static int ParseProcessId(string value)
    {
        if (!int.TryParse(value, out var processId) || processId <= 0) throw new NativeFailure("INVALID_ARGUMENT", "appId must be a process id returned by cua_list_apps.");
        return processId;
    }

    private static string RequiredString(JsonElement value, string property)
    {
        if (!value.TryGetProperty(property, out var item) || item.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(item.GetString()))
            throw new NativeFailure("INVALID_ARGUMENT", $"'{property}' is required.");
        return item.GetString()!;
    }

    private static string RequiredStringAllowEmpty(JsonElement value, string property)
    {
        if (!value.TryGetProperty(property, out var item) || item.ValueKind != JsonValueKind.String)
            throw new NativeFailure("INVALID_ARGUMENT", $"'{property}' must be a string.");
        return item.GetString()!;
    }

    private static int RequiredInt(JsonElement value, string property)
    {
        if (!value.TryGetProperty(property, out var item) || !item.TryGetInt32(out var number) || number < 0)
            throw new NativeFailure("INVALID_ARGUMENT", $"'{property}' must be a nonnegative integer.");
        return number;
    }

    private static int OptionalInt(JsonElement value, string property, int fallback, int min, int max)
    {
        if (!value.TryGetProperty(property, out var item)) return fallback;
        if (!item.TryGetInt32(out var number) || number < min || number > max) throw new NativeFailure("INVALID_ARGUMENT", $"'{property}' must be from {min} to {max}.");
        return number;
    }

    private static void Write(object value) => Console.Out.WriteLine(JsonSerializer.Serialize(value, JsonOptions));

    private sealed class Snapshot(string appId, string windowId)
    {
        public string AppId { get; } = appId;
        public string WindowId { get; } = windowId;
        public Dictionary<string, AutomationElement> Elements { get; } = [];
    }

    private sealed record ScreenshotMap(string SnapshotId, int PixelWidth, int PixelHeight, int WindowWidth, int WindowHeight);

    private sealed record AppLaunchTarget(string LaunchId, string Name, string Path);

    private sealed record ElementTarget(AutomationElement Element, string WindowId);

    internal sealed class NativeFailure(string code, string message) : Exception(message)
    {
        public string Code { get; } = code;
    }
}

internal static class Windows
{
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint INPUT_KEYBOARD = 1;
    public const uint GA_ROOT = 2;
    public const int SW_RESTORE = 9;
    public const uint MB_YESNO = 0x00000004;
    public const uint MB_ICONWARNING = 0x00000030;
    public const uint MB_DEFBUTTON2 = 0x00000100;
    public const uint MB_SETFOREGROUND = 0x00010000;
    public const uint MB_TOPMOST = 0x00040000;
    public const int IDYES = 6;

    public static bool EnumWindows(EnumWindowsCallback callback, IntPtr extra) => Native.EnumWindows(callback, extra);
    public static bool IsWindowVisible(IntPtr window) => Native.IsWindowVisible(window);
    public static bool IsWindow(IntPtr window) => Native.IsWindow(window);
    public static IntPtr GetForegroundWindow() => Native.GetForegroundWindow();
    public static bool ShowWindow(IntPtr window, int command) => Native.ShowWindow(window, command);
    public static bool SetForegroundWindow(IntPtr window) => Native.SetForegroundWindow(window);
    public static bool ActivateWindow(IntPtr window)
    {
        var foreground = Native.GetForegroundWindow();
        var foregroundThread = Native.GetWindowThreadProcessId(foreground, out _);
        var currentThread = Native.GetCurrentThreadId();
        var attached = foregroundThread != 0 && foregroundThread != currentThread
            && Native.AttachThreadInput(currentThread, foregroundThread, true);
        try
        {
            Native.ShowWindow(window, SW_RESTORE);
            Native.BringWindowToTop(window);
            return Native.SetForegroundWindow(window);
        }
        finally
        {
            if (attached) Native.AttachThreadInput(currentThread, foregroundThread, false);
        }
    }
    public static bool GetWindowRect(IntPtr window, out Rect bounds) => Native.GetWindowRect(window, out bounds);
    public static void GetWindowThreadProcessId(IntPtr window, out uint processId) => _ = Native.GetWindowThreadProcessId(window, out processId);
    public static bool PrintWindow(IntPtr window, IntPtr hdc, uint flags) => Native.PrintWindow(window, hdc, flags);
    public static bool SetProcessDpiAware() => Native.SetProcessDPIAware();
    public static bool HasInteractiveDesktop()
    {
        var desktop = Native.OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return false;
        try
        {
            var name = new StringBuilder(256);
            return Native.GetUserObjectInformation(desktop, 2, name, name.Capacity * sizeof(char), out _)
                && string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { Native.CloseDesktop(desktop); }
    }
    public static bool SetCursorPos(int x, int y) => Native.SetCursorPos(x, y);
    public static IntPtr WindowFromPoint(Point point) => Native.WindowFromPoint(point);
    public static IntPtr GetAncestor(IntPtr window, uint flags) => Native.GetAncestor(window, flags);
    public static int MessageBox(IntPtr owner, string text, string caption, uint type) => Native.MessageBox(owner, text, caption, type);
    public static void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra) => Native.mouse_event(flags, dx, dy, data, extra);
    public static void SendKeyboard(ushort key, ushort scan, uint flags)
    {
        var input = new Input { Type = INPUT_KEYBOARD, Union = new InputUnion { Keyboard = new KeyboardInput { VirtualKey = key, Scan = scan, Flags = flags } } };
        if (Native.SendInput(1, [input], Marshal.SizeOf<Input>()) != 1) throw new Program.NativeFailure("INPUT_FAILED", "Windows rejected keyboard input.");
    }

    public static string WindowTitle(IntPtr window)
    {
        var length = Native.GetWindowTextLength(window);
        if (length <= 0) return "";
        var text = new StringBuilder(Math.Min(length + 1, 4096));
        Native.GetWindowText(window, text, text.Capacity);
        return text.ToString();
    }

    public static string HandleId(IntPtr window) => window.ToInt64().ToString("X");
    public static IntPtr ParseHandle(string value)
    {
        if (!long.TryParse(value, System.Globalization.NumberStyles.HexNumber, null, out var handle)) throw new Program.NativeFailure("INVALID_ARGUMENT", "windowId is invalid.");
        return new IntPtr(handle);
    }

    public static IntPtr MainWindow(int processId)
    {
        IntPtr selected = IntPtr.Zero;
        EnumWindows((window, _) =>
        {
            GetWindowThreadProcessId(window, out var owner);
            if (owner == (uint)processId && IsWindowVisible(window)) { selected = window; return false; }
            return true;
        }, IntPtr.Zero);
        if (selected == IntPtr.Zero) throw new Program.NativeFailure("WINDOW_UNAVAILABLE", "The application has no visible window.");
        return selected;
    }

    public static int VirtualKey(string name)
    {
        var normalized = name.Trim().ToLowerInvariant();
        return normalized switch
        {
            "enter" or "return" => 0x0D, "tab" => 0x09, "escape" or "esc" => 0x1B,
            "backspace" => 0x08, "delete" => 0x2E, "space" => 0x20,
            "arrowup" or "up" => 0x26, "arrowdown" or "down" => 0x28,
            "arrowleft" or "left" => 0x25, "arrowright" or "right" => 0x27,
            "home" => 0x24, "end" => 0x23, "pageup" => 0x21, "pagedown" => 0x22,
            "shift" => 0x10, "control" or "ctrl" => 0x11, "alt" or "option" => 0x12, "win" or "meta" => 0x5B,
            _ when normalized.Length is 2 or 3 && normalized[0] == 'f' && int.TryParse(normalized[1..], out var functionKey) && functionKey is >= 1 and <= 24 => 0x6F + functionKey,
            _ when normalized.Length == 1 && ((normalized[0] >= 'a' && normalized[0] <= 'z') || (normalized[0] >= '0' && normalized[0] <= '9')) => char.ToUpperInvariant(normalized[0]),
            _ => throw new Program.NativeFailure("UNSUPPORTED_KEY", $"Key '{name}' is not supported by the Windows provider."),
        };
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct Point { public int X; public int Y; }

    public delegate bool EnumWindowsCallback(IntPtr window, IntPtr extra);

    [StructLayout(LayoutKind.Sequential)]
    private struct Input { public uint Type; public InputUnion Union; }

    [StructLayout(LayoutKind.Explicit, Size = 32)]
    private struct InputUnion { [FieldOffset(0)] public KeyboardInput Keyboard; }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput { public ushort VirtualKey; public ushort Scan; public uint Flags; public uint Time; public UIntPtr ExtraInfo; }

    private static class Native
    {
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr extra);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int MessageBox(IntPtr owner, string text, string caption, uint type);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr window);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool attachState);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
        [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr window);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int maxCount);
        [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr hdc, uint flags);
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint desiredAccess);
        [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder info, int length, out int needed);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
        [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, Input[] inputs, int size);
    }
}

internal static class AutomationApartment
{
    private static readonly BlockingCollection<Action> Queue = new();
    private static readonly TaskCompletionSource<object?> Started = new(TaskCreationOptions.RunContinuationsAsynchronously);

    static AutomationApartment()
    {
        var thread = new Thread(() =>
        {
            var initialized = false;
            try
            {
                var result = Native.RoInitialize(1);
                if (result < 0) Marshal.ThrowExceptionForHR(result);
                initialized = true;
                Started.TrySetResult(null);
                foreach (var work in Queue.GetConsumingEnumerable()) work();
            }
            catch (Exception error) { Started.TrySetException(error); }
            finally { if (initialized) Native.RoUninitialize(); }
        }) { IsBackground = true, Name = "hypercua-windows-uia" };
        thread.SetApartmentState(ApartmentState.MTA);
        thread.Start();
    }

    public static void Start() => Started.Task.GetAwaiter().GetResult();

    public static T Run<T>(Func<T> action)
    {
        Start();
        var completion = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        Queue.Add(() =>
        {
            try { completion.TrySetResult(action()); }
            catch (Exception error) { completion.TrySetException(error); }
        });
        return completion.Task.GetAwaiter().GetResult();
    }

    private static class Native
    {
        [DllImport("combase.dll")] public static extern int RoInitialize(uint initType);
        [DllImport("combase.dll")] public static extern void RoUninitialize();
    }
}
