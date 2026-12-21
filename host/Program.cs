using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Web.WebView2.Core;

namespace BunElectron.Host;

static class Program
{
    private static readonly Dictionary<string, WindowState> Windows = new();
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        WriteIndented = false
    };

    [STAThread]
    static void Main()
    {
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        // Hidden pump form to keep the message loop alive
        using var pump = new Form();
        pump.WindowState = FormWindowState.Minimized;
        pump.ShowInTaskbar = false;
        pump.Load += (_, _) =>
        {
            // Signal ready to Bun
            SendEvent(new JsonObject
            {
                ["event"] = "ready"
            });

            // Start reading stdin on background thread after pump is ready
            _ = Task.Run(() => StdinReaderLoop(pump));
        };
        pump.FormClosing += (_, _) => Environment.Exit(0);

        Application.Run(pump);
        Environment.Exit(0);
    }

    static async Task StdinReaderLoop(Form pump)
    {
        var reader = Console.In;
        string? line;
        var isFirstLine = true;

        while ((line = await reader.ReadLineAsync()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;

            // Strip BOM from first line if present
            if (isFirstLine && line.Length > 0 && line[0] == '\uFEFF')
            {
                line = line.Substring(1);
            }
            isFirstLine = false;

            if (string.IsNullOrWhiteSpace(line)) continue;

            try
            {
                var cmd = JsonNode.Parse(line)!;
                var type = cmd["cmd"]?.GetValue<string>() ?? "";

                // Dispatch to UI thread
                pump.BeginInvoke(() => DispatchCommand(type, cmd));
            }
            catch (Exception ex)
            {
                SendEvent(new JsonObject
                {
                    ["event"] = "error",
                    ["message"] = JsonValue.Create(ex.Message)
                });
            }
        }

        // stdin closed -> quit
        pump.BeginInvoke(Application.Exit);
    }

    static void DispatchCommand(string type, JsonNode cmd)
    {
        switch (type)
        {
            case "create_window":
                HandleCreateWindow(cmd);
                break;
            case "navigate":
                HandleNavigate(cmd);
                break;
            case "eval":
                HandleEval(cmd);
                break;
            case "show_devtools":
                HandleShowDevTools(cmd);
                break;
            case "set_title":
                HandleSetTitle(cmd);
                break;
            case "set_size":
                HandleSetSize(cmd);
                break;
            case "close":
                HandleClose(cmd);
                break;
            case "show":
                HandleShow(cmd);
                break;
            case "hide":
                HandleHide(cmd);
                break;
            case "send_to_renderer":
                HandleSendToRenderer(cmd);
                break;
            case "reply_to_renderer":
                HandleReplyToRenderer(cmd);
                break;
            case "quit":
                Application.Exit();
                break;
        }
    }

    static void HandleCreateWindow(JsonNode cmd)
    {
        var id = cmd["id"]?.GetValue<string>() ?? Guid.NewGuid().ToString();
        var url = cmd["url"]?.GetValue<string>() ?? "about:blank";
        var width = cmd["width"]?.GetValue<int>() ?? 1024;
        var height = cmd["height"]?.GetValue<int>() ?? 768;
        var title = cmd["title"]?.GetValue<string>() ?? "Bun Electron";
        var center = cmd["center"]?.GetValue<bool>() ?? true;
        var show = cmd["show"]?.GetValue<bool>() ?? true;
        var devTools = cmd["dev_tools"]?.GetValue<bool>() ?? false;
        var x = cmd["x"]?.GetValue<int>() ?? 0;
        var y = cmd["y"]?.GetValue<int>() ?? 0;

        var form = new Form
        {
            Text = title,
            Width = width,
            Height = height,
            StartPosition = center ? FormStartPosition.CenterScreen : FormStartPosition.Manual
        };
        if (!center)
        {
            form.Left = x;
            form.Top = y;
        }

        var webView = new WebView2
        {
            Dock = DockStyle.Fill
        };
        var windowState = new WindowState
        {
            Form = form,
            WebView = webView,
            AllowedOrigin = GetOrigin(url)
        };
        Windows[id] = windowState;

        form.Controls.Add(webView);

        // Initialize WebView2
        webView.CoreWebView2InitializationCompleted += async (_, args) =>
        {
            if (!args.IsSuccess)
            {
                SendEvent(new JsonObject
                {
                    ["event"] = "error",
                    ["window_id"] = JsonValue.Create(id),
                    ["message"] = JsonValue.Create("WebView2 init failed")
                });
                return;
            }

            var core = webView.CoreWebView2!;
            core.Settings.IsScriptEnabled = true;
            core.Settings.AreDevToolsEnabled = devTools;
            core.Settings.IsWebMessageEnabled = true;

            var readySent = false;
            core.NavigationCompleted += (_, _) =>
            {
                if (readySent) return;
                readySent = true;
                SendEvent(new JsonObject
                {
                    ["event"] = "ready_to_show",
                    ["window_id"] = JsonValue.Create(id)
                });
            };

            // Only accept bridge messages from the origin explicitly loaded by the main process.
            core.WebMessageReceived += (_, msgArgs) =>
            {
                try
                {
                    if (!IsTrustedSource(msgArgs.Source, windowState.AllowedOrigin)) return;
                    var msg = JsonNode.Parse(msgArgs.TryGetWebMessageAsString());
                    var channel = msg?["channel"]?.GetValue<string>();
                    if (string.IsNullOrWhiteSpace(channel)) return;

                    SendEvent(new JsonObject
                    {
                        ["event"] = "ipc_message",
                        ["window_id"] = JsonValue.Create(id),
                        ["channel"] = JsonValue.Create(channel),
                        ["request_id"] = msg?["request_id"]?.DeepClone(),
                        ["data"] = JsonValue.Create(msg?["data"]?.ToJsonString() ?? "null")
                    });
                }
                catch (Exception ex)
                {
                    SendEvent(new JsonObject
                    {
                        ["event"] = "error",
                        ["window_id"] = JsonValue.Create(id),
                        ["message"] = JsonValue.Create(ex.Message)
                    });
                }
            };

            // Inject a narrow IPC bridge. Invoke requests are correlated with request IDs.
            var bridge = """
(function() {
    var bridge = {
        _listeners: Object.create(null),
        _pending: Object.create(null),
        _nextRequestId: 0,
        on: function(ch, cb) {
            if (!this._listeners[ch]) this._listeners[ch] = [];
            this._listeners[ch].push(cb);
        },
        send: function(ch, data) {
            window.chrome.webview.postMessage(JSON.stringify({channel: ch, data: data}));
        },
        invoke: function(ch) {
            var args = Array.prototype.slice.call(arguments, 1);
            var requestId = Date.now().toString(36) + '-' + (++this._nextRequestId).toString(36);
            var self = this;
            return new Promise(function(resolve, reject) {
                self._pending[requestId] = { resolve: resolve, reject: reject };
                try {
                    window.chrome.webview.postMessage(JSON.stringify({
                        type: 'invoke', request_id: requestId, channel: ch, data: args
                    }));
                } catch (error) {
                    delete self._pending[requestId];
                    reject(error);
                }
            });
        },
        _resolve: function(requestId, data, error) {
            var pending = this._pending[requestId];
            if (!pending) return;
            delete this._pending[requestId];
            if (error) pending.reject(new Error(error));
            else pending.resolve(data);
        },
        _receive: function(ch, data) {
            (this._listeners[ch] || []).forEach(function(cb) {
                try { cb(data); } catch (error) { console.error('IPC listener error:', error); }
            });
        }
    };
    window.__bunElectronBridge = bridge;
    window.bunElectron = bridge;
})();
""";
            try
            {
                await core.AddScriptToExecuteOnDocumentCreatedAsync(bridge);
                webView.Source = new Uri(url);
            }
            catch (Exception ex)
            {
                SendEvent(new JsonObject
                {
                    ["event"] = "error",
                    ["window_id"] = JsonValue.Create(id),
                    ["message"] = JsonValue.Create(ex.Message)
                });
            }
        };

        _ = webView.EnsureCoreWebView2Async();

        form.FormClosed += (_, _) =>
        {
            Windows.Remove(id);
            SendEvent(new JsonObject
            {
                ["event"] = "window_closed",
                ["window_id"] = JsonValue.Create(id)
            });
        };

        if (show) form.Show();

        SendEvent(new JsonObject
        {
            ["event"] = "window_created",
            ["window_id"] = JsonValue.Create(id)
        });
    }

    static WindowState? GetWindow(string id)
    {
        return Windows.TryGetValue(id, out var w) ? w : null;
    }

    static void HandleNavigate(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        var url = cmd["url"]?.GetValue<string>();
        if (id == null || url == null) return;
        var w = GetWindow(id);
        if (w == null) return;
        w.AllowedOrigin = GetOrigin(url);
        w.WebView.CoreWebView2?.Navigate(url);
    }

    static async void HandleEval(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        var code = cmd["code"]?.GetValue<string>();
        var evalId = cmd["eval_id"]?.GetValue<string>();
        if (evalId == null) return;
        if (id == null || code == null)
        {
            SendEvalResult(id, evalId, null, "Invalid eval command");
            return;
        }
        var w = GetWindow(id);
        if (w?.WebView.CoreWebView2 == null)
        {
            SendEvalResult(id, evalId, null, "Window is not ready for JavaScript evaluation");
            return;
        }

        try
        {
            var result = await w.WebView.CoreWebView2.ExecuteScriptAsync(code);
            SendEvalResult(id, evalId, JsonNode.Parse(result), null);
        }
        catch (Exception ex)
        {
            SendEvalResult(id, evalId, null, ex.Message);
        }
    }

    static void HandleShowDevTools(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        if (id == null) return;
        var w = GetWindow(id);
        w?.WebView.CoreWebView2?.OpenDevToolsWindow();
    }

    static void HandleSetTitle(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        var title = cmd["title"]?.GetValue<string>();
        if (id == null || title == null) return;
        var w = GetWindow(id);
        if (w != null) w.Form.Text = title;
    }

    static void HandleSetSize(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        if (id == null) return;
        var w = GetWindow(id);
        if (w == null) return;

        if (cmd["width"] is JsonValue wv) w.Form.Width = (int)wv;
        if (cmd["height"] is JsonValue hv) w.Form.Height = (int)hv;
        if (cmd["x"] is JsonValue xv) w.Form.Left = (int)xv;
        if (cmd["y"] is JsonValue yv) w.Form.Top = (int)yv;
    }

    static async void HandleSendToRenderer(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        var channel = cmd["channel"]?.GetValue<string>();
        var data = cmd["data"]?.GetValue<string>() ?? "null";
        if (id == null || channel == null) return;
        var w = GetWindow(id);
        if (w?.WebView.CoreWebView2 == null) return;

        try
        {
            var encodedData = JsonSerializer.Serialize(data);
            var js = $"window.__bunElectronBridge._receive({JsonSerializer.Serialize(channel)}, JSON.parse({encodedData}))";
            await w.WebView.CoreWebView2.ExecuteScriptAsync(js);
        }
        catch (Exception ex)
        {
            SendEvent(new JsonObject { ["event"] = "error", ["window_id"] = id, ["message"] = ex.Message });
        }
    }

    static async void HandleReplyToRenderer(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        var requestId = cmd["request_id"]?.GetValue<string>();
        var data = cmd["data"]?.GetValue<string>() ?? "null";
        var error = cmd["error"]?.GetValue<string>();
        if (id == null || requestId == null) return;
        var w = GetWindow(id);
        if (w?.WebView.CoreWebView2 == null) return;

        try
        {
            var encodedData = JsonSerializer.Serialize(data);
            var encodedError = JsonSerializer.Serialize(error);
            var js = $"window.__bunElectronBridge._resolve({JsonSerializer.Serialize(requestId)}, JSON.parse({encodedData}), {encodedError})";
            await w.WebView.CoreWebView2.ExecuteScriptAsync(js);
        }
        catch (Exception ex)
        {
            SendEvent(new JsonObject { ["event"] = "error", ["window_id"] = id, ["message"] = ex.Message });
        }
    }

    static void HandleClose(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        if (id == null) return;
        var w = GetWindow(id);
        w?.Form.Close();
    }

    static void HandleShow(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        if (id == null) return;
        var w = GetWindow(id);
        w?.Form.Show();
    }

    static void HandleHide(JsonNode cmd)
    {
        var id = cmd["window_id"]?.GetValue<string>();
        if (id == null) return;
        var w = GetWindow(id);
        w?.Form.Hide();
    }

    static void SendEvalResult(string? windowId, string evalId, JsonNode? result, string? error)
    {
        var obj = new JsonObject
        {
            ["event"] = "eval_result",
            ["window_id"] = windowId,
            ["eval_id"] = evalId,
            ["result"] = result?.DeepClone(),
            ["error"] = error
        };
        SendEvent(obj);
    }

    static string? GetOrigin(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return null;
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return null;
        return uri.GetLeftPart(UriPartial.Authority);
    }

    static bool IsTrustedSource(string source, string? allowedOrigin)
    {
        if (allowedOrigin == null || !Uri.TryCreate(source, UriKind.Absolute, out var sourceUri) ||
            !Uri.TryCreate(allowedOrigin, UriKind.Absolute, out var allowedUri)) return false;
        return string.Equals(sourceUri.Scheme, allowedUri.Scheme, StringComparison.OrdinalIgnoreCase) &&
            string.Equals(sourceUri.Host, allowedUri.Host, StringComparison.OrdinalIgnoreCase) &&
            sourceUri.Port == allowedUri.Port;
    }

    static void SendEvent(JsonObject obj)
    {
        var json = obj.ToJsonString(JsonOptions);
        Console.Out.WriteLine(json);
        Console.Out.Flush();
    }
}

public class WindowState
{
    public required Form Form { get; init; }
    public required WebView2 WebView { get; init; }
    public string? AllowedOrigin { get; set; }
}