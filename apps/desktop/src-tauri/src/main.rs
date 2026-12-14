#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{atomic::{AtomicU64, Ordering}, Mutex},
};
use serde_json::{json, Value};
use tauri::Manager;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

struct Engine {
    child: Child,
    reader: BufReader<ChildStdout>,
    writer: ChildStdin,
}
impl Drop for Engine {
    fn drop(&mut self) {
        // This child was launched by Kutter. No arbitrary user process is affected.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
struct Backend { engine: Mutex<Engine>, counter: AtomicU64 }

#[tauri::command]
fn kutter_rpc(state: tauri::State<'_, Backend>, method: String, params: Value) -> Result<Value, String> {
    let supported = [
        "status", "sessions.list", "sessions.create", "sessions.messages",
        "models.list", "chat.send", "chat.start", "chat.poll", "chat.cancel", "sessions.execution", "sessions.setExecution", "tools.prepare", "tools.confirm", "telemetry.summary", "memory.list", "memory.search", "memory.write", "sessions.favorite", "skills.search", "mcp.list", "inspector.events", "inspector.context", "prompts.list", "prompts.history", "prompts.save", "prompts.activate", "prompts.compare", "skills.studioList", "skills.studioSave", "skills.studioActivate", "skills.studioRevision", "agents.create", "agents.start", "agents.cancel", "agents.retry", "artifacts.files", "artifacts.preview", "artifacts.observed", "artifacts.rollbackPreview", "artifacts.rollbackConfirm", "inspector.diff", "agents.list", "learning.list", "learning.propose", "learning.verify", "learning.approve", "learning.rollback", "memory.history", "memory.revise", "memory.archive", "integrations.mcp", "integrations.browser", "integrations.schedule", "integrations.plugin"
    ];
    if !supported.contains(&method.as_str()) { return Err("Unsupported RPC method".into()); }
    let id = state.counter.fetch_add(1, Ordering::SeqCst);
    let mut process = state.engine.lock().map_err(|_| "Backend unavailable".to_string())?;
    let request = json!({"id":id,"method":method,"params":params});
    process.writer.write_all(request.to_string().as_bytes()).map_err(|e|e.to_string())?;
    process.writer.write_all(b"\n").map_err(|e|e.to_string())?;
    process.writer.flush().map_err(|e|e.to_string())?;
    let mut line = String::new();
    if process.reader.read_line(&mut line).map_err(|e|e.to_string())? == 0 {
        return Err("Runtime terminated".into());
    }
    let response: Value = serde_json::from_str(&line).map_err(|_| "Invalid backend response".to_string())?;
    if response.get("id").and_then(Value::as_u64) != Some(id) {
        return Err("Backend correlation mismatch".into());
    }
    Ok(response)
}

fn start_backend() -> Result<Backend, Box<dyn std::error::Error>> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let path = root.join("packages/gateway/src/server.mjs");
    let mut command = Command::new("node");
    #[cfg(target_os = "windows")]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW: do not show a Node console.
    let mut child = command
        .arg(path)
        .current_dir(&root)
        .env("KUTTER_WORKSPACE", &root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let writer = child.stdin.take().ok_or("Missing backend stdin")?;
    let reader = BufReader::new(child.stdout.take().ok_or("Missing backend stdout")?);
    Ok(Backend { engine: Mutex::new(Engine { child, writer, reader }), counter: AtomicU64::new(1) })
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let state = start_backend().map_err(|e| format!("Kutter runtime failed: {e}"))?;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![kutter_rpc])
        .run(tauri::generate_context!())
        .expect("failed to start Kutter native desktop");
}
