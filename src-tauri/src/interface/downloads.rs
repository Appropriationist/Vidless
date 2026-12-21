use super::error::CommandError;
use crate::infrastructure::database::Database;
use crate::infrastructure::providers::bilibili::{BilibiliProvider, valid_bvid};
use crate::infrastructure::repositories::downloads::{
    DownloadRecord, DownloadRepository, RemoveDownloadError,
};
use crate::infrastructure::repositories::library::LibraryRepository;
use crate::infrastructure::repositories::loudness::LoudnessRepository;
use rusqlite::OptionalExtension;
use tauri::State;
use tokio::io::AsyncWriteExt;

#[tauri::command]
pub async fn downloads_list(
    database: State<'_, Database>,
) -> Result<Vec<DownloadRecord>, CommandError> {
    let mut records = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        DownloadRepository::list_with_tracks(&connection).map_err(CommandError::database)?
    };
    tokio::task::spawn_blocking(move || {
        for record in &mut records {
            record.check_file();
        }
        records
    })
    .await
    .map_err(CommandError::database)
}

#[derive(serde::Serialize)]
struct DownloadRemovalFailure {
    id: String,
    message: String,
}

#[derive(serde::Serialize)]
pub struct DownloadRemovalResult {
    failed: Vec<DownloadRemovalFailure>,
}

#[tauri::command]
pub async fn download_remove_many(
    proxy: State<'_, crate::infrastructure::media_proxy::MediaProxy>,
    database: State<'_, Database>,
    download_ids: Vec<String>,
    expected_account_session: String,
    delete_files: Option<bool>,
) -> Result<DownloadRemovalResult, CommandError> {
    let connection = database.0.lock().map_err(CommandError::database)?;
    super::account::check_account_session(&connection, &expected_account_session)?;
    let result = remove_downloads_with_policy(
        &connection,
        download_ids,
        delete_files.unwrap_or(true),
    );
    let _ = crate::infrastructure::offline_subtitles::prune(
        &connection,
        proxy.cache().ok().map(|cache| cache.as_ref()),
    );
    Ok(result)
}

fn remove_downloads(connection: &rusqlite::Connection, ids: Vec<String>) -> DownloadRemovalResult {
    remove_downloads_with_policy(connection, ids, true)
}

fn remove_downloads_with_policy(
    connection: &rusqlite::Connection,
    ids: Vec<String>,
    delete_files: bool,
) -> DownloadRemovalResult {
    let mut seen = std::collections::HashSet::new();
    let failed = ids
        .into_iter()
        .filter(|id| seen.insert(id.clone()))
        .filter_map(|id| {
            let message =
                match DownloadRepository::remove_with_policy(connection, &id, delete_files).err()? {
                RemoveDownloadError::Database(error) => error.to_string(),
                RemoveDownloadError::InProgress => "文件正在下载，请完成后再删除".into(),
                RemoveDownloadError::FileUnavailable => {
                    "无法删除下载文件，请确认文件未被占用并重试".into()
                }
            };
            Some(DownloadRemovalFailure { id, message })
        })
        .collect();
    DownloadRemovalResult { failed }
}

#[tauri::command]
pub fn mobile_download_directory(app: tauri::AppHandle) -> Result<String, CommandError> {
    use tauri::Manager;
    let directory = app
        .path()
        .app_data_dir()
        .map_err(CommandError::database)?
        .join("downloads");
    std::fs::create_dir_all(&directory).map_err(CommandError::database)?;
    Ok(directory.to_string_lossy().into_owned())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn android_download_destination(
    app: tauri::AppHandle,
    action: String,
) -> Result<serde_json::Value, CommandError> {
    tauri_plugin_android_player::download_destination(&app, &action)
        .await
        .map_err(CommandError::provider)
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[tauri::command]
pub async fn mobile_export_download(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    download_id: String,
) -> Result<(), CommandError> {
    use tauri::Manager;
    let target: String = {
        let connection = database
            .0
            .lock()
            .map_err(|_| CommandError::database("数据库正忙"))?;
        connection
            .query_row(
                "SELECT target_path FROM downloads WHERE id=?1 AND status='completed'",
                [&download_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(CommandError::database)?
            .ok_or_else(|| CommandError::validation("找不到已下载的歌曲"))?
    };
    let directory = app
        .path()
        .app_data_dir()
        .map_err(CommandError::database)?
        .join("downloads")
        .canonicalize()
        .map_err(CommandError::database)?;
    let path = std::path::PathBuf::from(target)
        .canonicalize()
        .map_err(CommandError::database)?;
    if !path.starts_with(directory) || !path.is_file() {
        return Err(CommandError::validation("下载文件不可用"));
    }
    #[cfg(target_os = "ios")]
    return tauri_plugin_ios_player::export_download(&app, &path)
        .await
        .map_err(CommandError::database);
    #[cfg(target_os = "android")]
    tauri_plugin_android_player::save_download(&app, &path)
        .await
        .map_err(CommandError::provider)
}

/// Arguments for [`download_track_v2`].
///
/// Tauri deserializes command arguments one by one, so a parameter object is
/// the only way to keep this command readable without an arity suppression.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTrackRequest {
    pub expected_account_session: String,
    pub track_id: String,
    pub bvid: String,
    pub cid: i64,
    pub title: String,
    pub target_directory: String,
    pub skip_existing: Option<bool>,
    pub audio_id: Option<u32>,
    pub export_format: Option<String>,
}

/// Open the downloads folder in the system file manager.
///
/// The page offers "打开下载目录", and a button that only copies a path is not the
/// same promise. The path is checked first: a folder that was moved or deleted
/// should say so rather than opening the file manager on nothing.
#[tauri::command]
pub async fn download_reveal_directory(
    app: tauri::AppHandle,
    path: String,
) -> Result<(), CommandError> {
    /*
      Android has no xdg-open and the app's managed copy lives in private
      storage that a file manager cannot browse anyway. Open the system
      Downloads destination through the player plugin; the JS-side selection
      remembers which folder the user chose there.
    */
    #[cfg(target_os = "android")]
    {
        tauri_plugin_android_player::reveal_downloads(&app)
            .await
            .map_err(CommandError::provider)?;
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    let _ = &app;
    let directory = std::path::PathBuf::from(path.trim());
    if directory.as_os_str().is_empty() {
        return Err(CommandError::validation("还没有设置下载目录"));
    }
    if !directory.is_dir() {
        return Err(CommandError::validation("下载目录不存在，可能已被移动或删除"));
    }
    #[cfg(target_os = "windows")]
    {
        // `explorer` returns 1 even when it succeeds, so the status is not checked.
        std::process::Command::new("explorer")
            .arg(directory.as_os_str())
            .spawn()
            .map_err(|_| CommandError::validation("无法打开文件管理器"))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(directory.as_os_str())
            .spawn()
            .map_err(|_| CommandError::validation("无法打开访达"))?;
    }
    #[cfg(all(unix, not(target_os = "macos"), not(target_os = "android"), not(target_os = "ios")))]
    {
        std::process::Command::new("xdg-open")
            .arg(directory.as_os_str())
            .spawn()
            .map_err(|_| CommandError::validation("无法打开文件管理器"))?;
    }
    Ok(())
}

/// Register a batch of tracks as queued downloads before any file is fetched.
/// Without this the list only ever shows the track being transferred, because a
/// record is created when its download starts and a batch runs serially. A
/// hundred-song download therefore looked like a hundred one-song downloads.
///
/// Registering up front makes the whole queue visible immediately: every row
/// arrives as `queued`, and the worker claims those rows one at a time through
/// [`download_track_v2`]. A queued row belongs to the queue until a worker claims
/// it; preparing the same list again leaves it, and any in-flight/completed row,
/// untouched. Failed entries (including rows marked failed at startup after a
/// crash) may be replaced by a fresh queued row for the retry.
#[tauri::command]
pub async fn download_queue_prepare(
    database: State<'_, Database>,
    expected_account_session: String,
    requests: Vec<DownloadQueueEntry>,
) -> Result<usize, CommandError> {
    let connection = database
        .0
        .lock()
        .map_err(|_| CommandError::database("数据库正忙"))?;
    super::account::check_account_session(&connection, &expected_account_session)?;
    prepare_download_queue(&connection, &requests).map_err(CommandError::database)
}

/// One entry in a prepared download queue.
#[derive(serde::Deserialize)]
pub struct DownloadQueueEntry {
    pub track_id: String,
    pub bvid: String,
    pub cid: i64,
    pub target_directory: String,
}

/// The only existing row [`claim_download`] is allowed to resume is a batch row
/// that no transfer has touched. `downloading` is owned by a live worker, even
/// when the account/session changed or the app is still shutting that worker down.
fn prepare_download_queue(
    connection: &rusqlite::Connection,
    requests: &[DownloadQueueEntry],
) -> rusqlite::Result<usize> {
    // One transaction for the list: a failure part way through must not publish
    // only a prefix of the queue as ready.
    let tx = rusqlite::Transaction::new_unchecked(
        connection,
        rusqlite::TransactionBehavior::Immediate,
    )?;
    let mut created = 0usize;
    for entry in requests {
        let DownloadQueueEntry {
            track_id,
            bvid,
            cid,
            target_directory,
        } = entry;
        if !valid_bvid(bvid) || *cid <= 0 || *track_id != format!("bilibili:{bvid}:{cid}") {
            continue;
        }
        let target = std::path::PathBuf::from(target_directory).join(format!("{track_id}.m4a"));
        if LibraryRepository::get(&tx, track_id)?.is_none() {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        // Do not overwrite an in-flight attempt, a completed download (the retry
        // skips it) or another queued row. Failed/missing rows are history:
        // replacing them gives this attempt its own clean identity.
        let inserted = tx.execute(
            "INSERT INTO downloads(id,track_id,target_path,status)
             SELECT ?1,?2,?3,'queued'
             WHERE NOT EXISTS(
                 SELECT 1 FROM downloads WHERE track_id=?2 AND status IN ('queued','downloading','completed')
             )",
            rusqlite::params![
                uuid::Uuid::new_v4().to_string(),
                track_id,
                target.to_string_lossy()
            ],
        )?;
        if inserted == 1 {
            tx.execute(
                "DELETE FROM downloads WHERE track_id=?1 AND status IN ('failed','missing')",
                [track_id],
            )?;
            created += 1;
        }
    }
    tx.commit()?;
    Ok(created)
}

/// Claim the one row a worker owns for this attempt.
///
/// A row registered by `download_queue_prepare` already exists, so the worker
/// takes that row over instead of inserting a second one or rejecting it as
/// another active download. Both paths (existing queued row and new single
/// download) are claimed in one transaction; two callers racing for the same
/// track get `DownloadClaimError::InProgress` for the loser. `downloading` is
/// never claimable here, including after an account switch.
fn claim_download(
    connection: &rusqlite::Connection,
    download_id: &str,
    track_id: &str,
    target_path: &str,
) -> Result<String, DownloadClaimError> {
    // IMMEDIATE takes the SQLite write reservation before the EXISTS read. Even
    // a second connection can therefore not claim/read the same queued row between
    // our SELECT and UPDATE.
    let tx = rusqlite::Transaction::new_unchecked(
        connection,
        rusqlite::TransactionBehavior::Immediate,
    )?;
    let active: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM downloads WHERE track_id=?1 AND status IN ('queued','downloading'))",
        [track_id],
        |row| row.get(0),
    )?;
    if !active {
        DownloadRepository::create(&tx, download_id, track_id, target_path)?;
    }
    // With two legacy queued rows, the newest one is the row visible at the top
    // of the queue. UPDATE ... RETURNING claims exactly one, without deleting any
    // other row a concurrent prepare/list could be reading.
    let claimed = tx
        .query_row(
            "UPDATE downloads SET status='downloading',
                 target_path=?2,received_bytes=0,total_bytes=NULL,error_message=NULL,
                 updated_at=CURRENT_TIMESTAMP
             WHERE id=(
                 SELECT id FROM downloads
                 WHERE track_id=?1 AND status='queued'
                 ORDER BY rowid DESC LIMIT 1
             ) AND status='queued'
             RETURNING id",
            rusqlite::params![track_id, target_path],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(id) = claimed else {
        // Dropping the transaction rolls back the provisional INSERT above. In
        // particular, an existing downloading row stays untouched and nobody
        // gets a second transfer or a second record.
        return Err(DownloadClaimError::InProgress);
    };
    tx.commit()?;
    Ok(id)
}

#[derive(Debug, PartialEq)]
enum DownloadClaimError {
    Database(rusqlite::Error),
    InProgress,
}

impl From<rusqlite::Error> for DownloadClaimError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

/// End only unfinished rows a batch registered. A `downloading` row belongs to
/// a live worker and is never cancelled behind its back: the batch stops between
/// files, so that one is allowed to finish (and commit its own completed/failed
/// status) first. Failed rows keep their original error.
fn cancel_queued_downloads(
    connection: &rusqlite::Connection,
    track_ids: &[String],
    message: Option<&str>,
) -> rusqlite::Result<usize> {
    let tx = rusqlite::Transaction::new_unchecked(
        connection,
        rusqlite::TransactionBehavior::Immediate,
    )?;
    let mut cancelled = 0usize;
    let message = message
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .unwrap_or("批量下载已取消，可以重新下载");
    for track_id in track_ids {
        cancelled += tx.execute(
            "UPDATE downloads SET status='failed',error_message=?2,
                 updated_at=CURRENT_TIMESTAMP
             WHERE track_id=?1 AND status='queued'",
            rusqlite::params![track_id, message],
        )?;
    }
    tx.commit()?;
    Ok(cancelled)
}

#[tauri::command]
pub async fn download_queue_cancel(
    database: State<'_, Database>,
    expected_account_session: String,
    track_ids: Vec<String>,
    message: Option<String>,
) -> Result<usize, CommandError> {
    let connection = database
        .0
        .lock()
        .map_err(|_| CommandError::database("数据库正忙"))?;
    super::account::check_account_session(&connection, &expected_account_session)?;
    cancel_queued_downloads(&connection, &track_ids, message.as_deref())
        .map_err(CommandError::database)
}

/// A failed attempt must not leave the worker's row `downloading` forever. Only
/// the still-current account may publish the failure to its own database.
fn fail_claimed_download(
    database: &Database,
    download_id: &str,
    expected_account_session: &str,
    message: &str,
) {
    if let Ok(connection) = database.0.lock()
        && super::account::check_account_session(&connection, expected_account_session).is_ok()
    {
        let _ = DownloadRepository::fail(&connection, download_id, message);
    }
}

#[tauri::command]
pub async fn download_track_v2(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    request: DownloadTrackRequest,
) -> Result<bool, CommandError> {
    let DownloadTrackRequest {
        expected_account_session,
        track_id,
        bvid,
        cid,
        title,
        target_directory,
        skip_existing,
        audio_id,
        export_format,
    } = request;
    use crate::infrastructure::diagnostics::{Area, Outcome, Step, Trace};
    let expected_profile = {
        let connection = database
            .0
            .lock()
            .map_err(|_| CommandError::database("数据库正忙"))?;
        super::account::check_account_session(&connection, &expected_account_session)?;
        crate::interface::media::profile(&database)
    };
    let mut trace = Trace::for_profile(&app, expected_profile.clone(), Area::Download);
    trace.event.bvid = Some(bvid.clone());
    trace.event.cid = u64::try_from(cid).ok();
    trace.event.requested_quality = audio_id;
    let mut stage = Step::Destination;
    trace.emit(stage, Outcome::Started, None);
    let mut claimed_download: Option<String> = None;
    let run = async {
        let result: Result<bool, CommandError> = async {
    if !valid_bvid(&bvid) || cid <= 0 || track_id != format!("bilibili:{bvid}:{cid}") {
        return Err(CommandError::validation("无效的下载歌曲标识"));
    }
    let directory = std::path::PathBuf::from(target_directory)
        .canonicalize()
        .map_err(|_| CommandError::validation("下载目录不存在或不可访问"))?;
    if !directory.is_dir() {
        return Err(CommandError::validation("下载位置不是目录"));
    }
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    {
        use tauri::Manager;
        let allowed = app
            .path()
            .app_data_dir()
            .map_err(CommandError::database)?
            .join("downloads")
            .canonicalize()
            .map_err(CommandError::database)?;
        if directory != allowed {
            return Err(CommandError::validation("移动端下载仅写入应用私有目录"));
        }
    }
    #[cfg(target_os = "android")]
    if !tauri_plugin_android_player::download_destination(&app, "status")
        .await
        .map_err(CommandError::provider)?
        .get("available")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return Err(CommandError::validation("请先选择或重新授权下载目录"));
    }

    let requested_audio = audio_id.unwrap_or(0);
    if requested_audio > 40000 {
        return Err(CommandError::validation("不支持的下载音质"));
    }
    let export_format = export_format.as_deref().unwrap_or("auto");
    if !["auto", "original", "flac"].contains(&export_format) {
        return Err(CommandError::validation("不支持的下载格式"));
    }
    let existing_file = {
        let connection = database
            .0
            .lock()
            .map_err(|_| CommandError::database("数据库正忙"))?;
        super::account::check_account_session(&connection, &expected_account_session)?;
        if LibraryRepository::get(&connection, &track_id)
            .map_err(CommandError::database)?
            .is_none()
        {
            return Err(CommandError::validation("请先播放歌曲再下载"));
        }
        if skip_existing.unwrap_or(false) {
            DownloadRepository::existing_file(&connection, &track_id).map_err(CommandError::database)?
        } else {
            None
        }
    };
    #[cfg(not(target_os = "android"))]
    if existing_file.is_some() {
        return Ok(false);
    }
    #[cfg(target_os = "android")]
    if let Some(path) = existing_file.as_deref().map(std::path::Path::new) {
        trace.emit(stage, Outcome::Succeeded, None);
        stage = Step::Export;
        trace.emit(stage, Outcome::Started, None);
        let exported = tauri_plugin_android_player::restore_download(&app, path)
            .await
            .map_err(CommandError::provider)?;
        let connection = database
            .0
            .lock()
            .map_err(|_| CommandError::database("数据库正忙"))?;
        super::account::check_account_session(&connection, &expected_account_session)?;
        // This branch returns earlier than the main trace epilogue; skipped
        // export is not a fresh completed download.
        return Ok(exported);
    } else {
        trace.emit(stage, Outcome::Succeeded, None);
    }
    #[cfg(not(target_os = "android"))]
    trace.emit(stage, Outcome::Succeeded, None);
    stage = Step::Source;
    trace.emit(stage, Outcome::Started, None);
    let source = provider
        .playback_source_for_download(&bvid, cid, requested_audio)
        .await
        .map_err(CommandError::bilibili)?;
    let format = download_media_format(&source, requested_audio, export_format)?;
    let loudness = provider.cached_loudness(&bvid, cid).await;
    trace.event.actual_quality = Some(source.quality_id);
    trace.event.codec = Some(source.codecs.clone());
    let target = directory.join(download_filename(&title, &bvid, cid, &format.quality_tag, format.extension));
    let download_id = {
        let connection = database
            .0
            .lock()
            .map_err(|_| CommandError::database("数据库正忙"))?;
        super::account::check_account_session(&connection, &expected_account_session)?;
        let id = claim_download(
            &connection,
            &uuid::Uuid::new_v4().to_string(),
            &track_id,
            &target.to_string_lossy(),
        )
        .map_err(|error| match error {
            DownloadClaimError::InProgress => CommandError::validation("这首歌曲正在下载中"),
            DownloadClaimError::Database(error) => CommandError::database(error),
        })?;
        // The prepared row is only a queued intent. Its provisional `.m4a` is not
        // what gets written; `complete` must point at the real output format/title.
        connection
            .execute(
                "UPDATE downloads SET target_path=?2 WHERE id=?1 AND status='downloading'",
                rusqlite::params![id, target.to_string_lossy()],
            )
            .map_err(CommandError::database)?;
        claimed_download = Some(id.clone());
        id
    };
    let temporary = directory.join(format!(".download-{download_id}.part"));
    let converted = directory.join(format!(".download-{download_id}.flac.part"));
    trace.emit(stage, Outcome::Succeeded, None);
    stage = Step::Transfer;
    trace.emit(stage, Outcome::Started, None);
    let result: Result<i64, Box<dyn std::error::Error + Send + Sync>> = async {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(600))
            .user_agent("Mozilla/5.0 Resonance/0.1")
            .build()?;
        let urls = std::iter::once(source.audio_url)
            .chain(source.backup_urls)
            .collect::<Vec<_>>();
        let (mut response, _) =
            crate::infrastructure::media_proxy::fetch_upstream(&client, &urls, None)
                .await
                .map_err(std::io::Error::other)?;
        trace.event.http = Some(response.status().as_u16());
        let total = response.content_length().map(|value| value as i64);
        if let Ok(connection) = database.0.lock()
            && super::account::check_account_session(&connection, &expected_account_session).is_ok()
        {
            let _ = DownloadRepository::progress(&connection, &download_id, 0, total);
        }
        let mut file = tokio::fs::File::create(&temporary).await?;
        let mut received = 0_i64;
        let mut last_reported = 0_i64;
        while let Some(chunk) = response.chunk().await.map_err(reqwest::Error::without_url)? {
            file.write_all(&chunk).await?;
            received += chunk.len() as i64;
            if received - last_reported >= 512 * 1024 {
                if let Ok(connection) = database.0.lock()
                    && super::account::check_account_session(&connection, &expected_account_session).is_ok()
                {
                    let _ =
                        DownloadRepository::progress(&connection, &download_id, received, total);
                }
                last_reported = received;
            }
        }
        if received == 0 || total.is_some_and(|total| received != total) {
            return Err(std::io::Error::other("音频下载不完整，请重新下载").into());
        }
        file.flush().await?;
        drop(file);
        trace.event.bytes = Some(received as u64);
        if format.extract_flac {
            trace.emit(stage, Outcome::Succeeded, None);
            stage = Step::Convert;
            trace.emit(stage, Outcome::Started, None);
            let input = temporary.clone();
            let output = converted.clone();
            received = tokio::task::spawn_blocking(move || {
                crate::infrastructure::flac_export::export(&input, &output)
            })
            .await?? as i64;
            tokio::fs::rename(&converted, &target).await?;
            let _ = tokio::fs::remove_file(&temporary).await;
        } else {
            tokio::fs::rename(&temporary, &target).await?;
        }
        #[cfg(target_os = "android")]
        {
            trace.emit(stage, Outcome::Succeeded, None);
            stage = Step::Export;
            trace.emit(stage, Outcome::Started, None);
            tauri_plugin_android_player::save_download(&app, &target)
                .await
                .map_err(std::io::Error::other)?;
        }
        Ok(received)
    }
    .await;
    match result {
        Ok(received) => {
            trace.emit(stage, Outcome::Succeeded, None);
            stage = Step::Database;
            trace.emit(stage, Outcome::Started, None);
            let connection = database
                .0
                .lock()
                .map_err(|_| CommandError::database("数据库正忙"))?;
            super::account::check_account_session(&connection, &expected_account_session)?;
            DownloadRepository::complete(&connection, &download_id, received)
                .map_err(CommandError::database)?;
            if let Some(descriptor) = loudness.as_ref() {
                let _ = LoudnessRepository::save_for_session(
                    &connection,
                    &expected_account_session,
                    descriptor,
                );
            }
            return Ok(true);
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(&temporary).await;
            let _ = tokio::fs::remove_file(&converted).await;
            fail_claimed_download(
                &database,
                &download_id,
                &expected_account_session,
                &error.to_string(),
            );
            return Err(CommandError::provider(format!("下载失败: {error}")));
        }
    }
    }.await;
        result
    };
    let operation = run.await;
    if let Err(error) = &operation {
        if let Some(download_id) = claimed_download.as_deref() {
            let message = match error.code {
                "account_changed" => "B 站账号已变更，请重试",
                _ => &error.message,
            };
            fail_claimed_download(
                &database,
                download_id,
                &expected_account_session,
                message,
            );
        }
    }
    let operation: Result<bool, CommandError> = operation;
    if operation.is_ok() {
        crate::infrastructure::offline_media::schedule(
            &app,
            track_id,
            bvid,
            cid,
            expected_account_session,
            None,
        );
    }
    match &operation {
        Ok(true) => trace.emit(stage, Outcome::Succeeded, None),
        Ok(false) => trace.emit(stage, Outcome::Skipped, None),
        Err(error) => trace.emit(
            stage,
            Outcome::Failed,
            Some(match (stage, error.code) {
                (Step::Destination, "invalid_input") => "permission_denied",
                (Step::Convert, _) => "convert_failed",
                (Step::Export, _) => "export_failed",
                (Step::Transfer, _) => "transfer_failed",
                (_, code) => code,
            }),
        ),
    };
    operation
}

/// Deprecated flat-argument form of [`download_track_v2`], kept for plugin and
/// older frontend builds. New callers must use the `_v2` command.
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "deprecated flat IPC shim; use download_track_v2"
)]
pub async fn download_track(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    expected_account_session: String,
    track_id: String,
    bvid: String,
    cid: i64,
    title: String,
    target_directory: String,
    skip_existing: Option<bool>,
    audio_id: Option<u32>,
    export_format: Option<String>,
) -> Result<bool, CommandError> {
    eprintln!(
        "[deprecated] download_track is deprecated; use download_track_v2 with a request object"
    );
    download_track_v2(
        app,
        database,
        provider,
        DownloadTrackRequest {
            expected_account_session,
            track_id,
            bvid,
            cid,
            title,
            target_directory,
            skip_existing,
            audio_id,
            export_format,
        },
    )
    .await
}

struct DownloadMediaFormat {
    extension: &'static str,
    quality_tag: String,
    extract_flac: bool,
}

fn download_media_format(
    source: &crate::infrastructure::providers::bilibili::PlaybackSource,
    requested_audio: u32,
    export_format: &str,
) -> Result<DownloadMediaFormat, CommandError> {
    if requested_audio != 0 && source.quality_id != requested_audio {
        return Err(CommandError::validation(
            "当前视频或账号无法获取所选音质，请重新选择",
        ));
    }
    let lossless = source.codecs.eq_ignore_ascii_case("flac");
    if export_format == "flac" && !lossless {
        return Err(CommandError::validation(
            "当前音源没有可用的无损音轨，请选择 AAC 或其他视频",
        ));
    }
    let original_extension = audio_download_extension(&source.mime_type, &source.codecs)
        .ok_or_else(|| CommandError::validation("这个音频格式暂不支持下载"))?;
    let extract_flac = lossless && original_extension == "m4a" && export_format != "original";
    let quality_tag = if original_extension == "mp4" {
        "Original".to_owned()
    } else if lossless {
        "HiRes".to_owned()
    } else {
        format!("AAC-{}k", (source.bandwidth + 500) / 1000)
    };
    Ok(DownloadMediaFormat {
        extension: if extract_flac {
            "flac"
        } else {
            original_extension
        },
        quality_tag,
        extract_flac,
    })
}

// Preserve the source container. Bilibili Hi-Res is usually FLAC inside MP4:
// renaming those bytes to .flac or .mp3 does not convert the audio.
fn audio_download_extension(mime: &str, codecs: &str) -> Option<&'static str> {
    match mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "audio/mp4" | "application/mp4" => Some("m4a"),
        "video/mp4" => Some("mp4"),
        "audio/flac" | "audio/x-flac" => Some("flac"),
        "audio/aac" | "audio/x-aac" => Some("aac"),
        "audio/mpeg" => Some("mp3"),
        "" if codecs.starts_with("mp4a") || codecs.eq_ignore_ascii_case("flac") => Some("m4a"),
        _ => None,
    }
}

// Leave room within the 255-byte limit for Android MediaStore's pending prefix.
const MAX_DOWNLOAD_FILENAME_BYTES: usize = 235;

fn download_filename(
    title: &str,
    bvid: &str,
    cid: i64,
    quality_tag: &str,
    extension: &str,
) -> String {
    let suffix = format!("-{bvid}-{cid}-{quality_tag}.{extension}");
    let title = safe_filename(title, MAX_DOWNLOAD_FILENAME_BYTES - suffix.len());
    format!("{title}{suffix}")
}

fn safe_filename(title: &str, max_bytes: usize) -> String {
    let mut value = String::new();
    for character in title
        .chars()
        .filter(|character| {
            !matches!(
                character,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            ) && !character.is_control()
        })
        .take(80)
    {
        if value.len() + character.len_utf8() > max_bytes {
            break;
        }
        value.push(character);
    }
    let value = value.trim().trim_matches('.');
    if value.is_empty() {
        "未命名歌曲".into()
    } else {
        value.into()
    }
}

#[cfg(test)]
mod tests {
    use super::DownloadRepository;
    #[test]
    fn removing_all_downloads_leaves_only_active_and_reports_its_id_once() {
        use super::{DownloadRepository, remove_downloads};
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-test-{}.m4a", uuid::Uuid::new_v4()));
        let missing = path.with_extension("missing");
        let active = path.with_extension("part");
        std::fs::write(&path, b"fixture").unwrap();
        for (id, target) in [
            ("saved", &path),
            ("failed", &missing),
            ("active", &active),
            ("missing", &missing),
        ] {
            DownloadRepository::create(&connection, id, "track", target.to_str().unwrap()).unwrap();
        }
        DownloadRepository::complete(&connection, "saved", 7).unwrap();
        DownloadRepository::complete(&connection, "missing", 7).unwrap();
        DownloadRepository::fail(&connection, "failed", "fixture").unwrap();

        let result = remove_downloads(
            &connection,
            ["active", "saved", "missing", "failed", "active"]
                .into_iter()
                .map(String::from)
                .collect(),
        );
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.failed[0].id, "active");
        assert!(!path.exists());
        let records = DownloadRepository::list(&connection).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, "active");
    }

    #[test]
    fn remove_can_keep_the_download_file_while_forgetting_the_record() {
        use super::{DownloadRepository, remove_downloads, remove_downloads_with_policy};
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-test-{}.m4a", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"fixture").unwrap();
        DownloadRepository::create(&connection, "saved", "track", path.to_str().unwrap()).unwrap();
        DownloadRepository::complete(&connection, "saved", 7).unwrap();
        let result = remove_downloads_with_policy(&connection, vec!["saved".into()], false);
        assert!(result.failed.is_empty());
        assert!(path.is_file());
        assert!(DownloadRepository::list(&connection).unwrap().is_empty());
        // A missing completed record no longer blocks either policy.
        DownloadRepository::create(&connection, "gone", "track", path.to_str().unwrap()).unwrap();
        DownloadRepository::complete(&connection, "gone", 7).unwrap();
        std::fs::remove_file(&path).unwrap();
        let result = remove_downloads(&connection, vec!["gone".into()]);
        assert!(result.failed.is_empty());
        assert!(DownloadRepository::list(&connection).unwrap().is_empty());
    }

    #[test]
    fn download_extension_preserves_the_container_even_for_lossless_audio() {
        assert_eq!(
            super::audio_download_extension("audio/mp4", "fLaC"),
            Some("m4a")
        );
        assert_eq!(
            super::audio_download_extension("audio/mp4; codecs=mp4a.40.2", "mp4a.40.2"),
            Some("m4a")
        );
        assert_eq!(
            super::audio_download_extension("audio/flac", "flac"),
            Some("flac")
        );
        assert_eq!(
            super::audio_download_extension("audio/aac", "mp4a.40.2"),
            Some("aac")
        );
        assert_eq!(
            super::audio_download_extension("text/html", "mp4a.40.2"),
            None
        );
    }
    #[test]
    fn filename_removes_cross_platform_reserved_characters() {
        assert_eq!(super::safe_filename("a/b:c*?\"<>|", 80), "abc");
        assert_eq!(super::safe_filename("...", 80), "未命名歌曲");
    }

    #[test]
    fn downloads_keep_progressive_mp4_and_reject_unavailable_explicit_quality() {
        use super::{download_filename, download_media_format};
        use crate::infrastructure::providers::bilibili::PlaybackSource;
        let source = PlaybackSource {
            quality_id: 0,
            audio_url: "https://cdn.test/sample.mp4".into(),
            backup_urls: vec![],
            mime_type: "video/mp4".into(),
            codecs: String::new(),
            bandwidth: 321_907,
        };
        for export in ["auto", "original"] {
            let format = download_media_format(&source, 0, export).unwrap();
            assert!(!format.extract_flac);
            assert_eq!(format.extension, "mp4");
            assert_eq!(
                download_filename(
                    "Sample",
                    "BV1fs411U7ot",
                    3939226,
                    &format.quality_tag,
                    format.extension
                ),
                "Sample-BV1fs411U7ot-3939226-Original.mp4"
            );
        }
        assert!(download_media_format(&source, 0, "flac").is_err());
        assert!(download_media_format(&source, 30280, "auto").is_err());
    }

    #[test]
    fn download_filename_fits_media_store_without_cutting_multibyte_characters() {
        use super::download_filename;

        let bvid = "BV1v5wyzBESJ";
        let cid = 25_704_793_303;
        let suffix = format!("-{bvid}-{cid}-HiRes.flac");
        for character in ["歌", "🎵"] {
            let title = character.repeat(80);
            let filename = download_filename(&title, bvid, cid, "HiRes", "flac");
            assert!(format!(".pending-1795573281-{filename}").len() <= 255);
            let truncated_title = filename.strip_suffix(&suffix).unwrap();
            assert!(title.starts_with(truncated_title));
            assert!(truncated_title.len() + character.len() + suffix.len() > 235);
        }
        assert_eq!(
            download_filename("歌名", bvid, cid, "AAC-192k", "m4a"),
            format!("歌名-{bvid}-{cid}-AAC-192k.m4a")
        );
    }

    fn queue_fixture(id: &str, directory: &str) -> super::DownloadQueueEntry {
        super::DownloadQueueEntry {
            track_id: format!("bilibili:BVTEST00001:{id}"),
            bvid: "BVTEST00001".into(),
            cid: id.parse().unwrap(),
            target_directory: directory.into(),
        }
    }

    fn queue_track(connection: &rusqlite::Connection, id: &str) {
        connection
            .execute(
                "INSERT INTO tracks(id,source_item_id,title) VALUES (?1,'source',?2)",
                rusqlite::params![format!("bilibili:BVTEST00001:{id}"), format!("歌曲 {id}")],
            )
            .unwrap();
    }

    #[test]
    fn queued_batch_row_is_claimed_by_existing_id_once_and_finishes_on_that_id() {
        use super::{claim_download, DownloadClaimError};
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid)
                 VALUES ('source','bilibili','BVTEST00001',1);",
            )
            .unwrap();
        queue_track(&connection, "1");
        let prepared = vec![queue_fixture("1", "C:/music")];
        assert_eq!(
            super::prepare_download_queue(&connection, &prepared).unwrap(),
            1
        );
        let rows = DownloadRepository::list(&connection).unwrap();
        assert_eq!(rows.len(), 1);
        let queued_id = rows[0].id.clone();
        assert_eq!(rows[0].status, "queued");

        let claimed_id = claim_download(
            &connection,
            "unused-new-id",
            &prepared[0].track_id,
            "C:/music/actual/Song-BVTEST00001-1-AAC-192k.m4a",
        )
        .unwrap();
        assert_eq!(claimed_id, queued_id);
        assert_eq!(
            claim_download(&connection, "other", &prepared[0].track_id, "other"),
            Err(DownloadClaimError::InProgress)
        );
        // Transfer uses the claimed id for real output paths and completion.
        DownloadRepository::progress(&connection, &claimed_id, 12, Some(24)).unwrap();
        let rows = DownloadRepository::list(&connection).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, queued_id);
        assert_eq!(rows[0].status, "downloading");
        assert_eq!(rows[0].target_path, "C:/music/actual/Song-BVTEST00001-1-AAC-192k.m4a");
        DownloadRepository::complete(&connection, &claimed_id, 24).unwrap();
        let rows = DownloadRepository::list(&connection).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, queued_id);
        assert_eq!(rows[0].status, "completed");
        assert_eq!(rows[0].received_bytes, 24);
    }

    #[test]
    fn preparing_an_already_queued_or_downloading_row_changes_nothing() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid)
                 VALUES ('source','bilibili','BVTEST00001',1);",
            )
            .unwrap();
        queue_track(&connection, "1");
        queue_track(&connection, "2");
        let one = vec![queue_fixture("1", "C:/first")];
        let two = vec![queue_fixture("2", "C:/first")];
        assert_eq!(super::prepare_download_queue(&connection, &one).unwrap(), 1);
        let queued = DownloadRepository::list(&connection).unwrap().remove(0);
        assert_eq!(super::prepare_download_queue(&connection, &one).unwrap(), 0);
        assert_eq!(
            DownloadRepository::list(&connection).unwrap()[0].id,
            queued.id
        );

        assert_eq!(super::prepare_download_queue(&connection, &two).unwrap(), 1);
        let second = DownloadRepository::list(&connection)
            .unwrap()
            .into_iter()
            .find(|row| row.track_id == two[0].track_id)
            .unwrap();
        // Change directory and attempt to prepare again mid-transfer: this used
        // to delete the worker's row (EXISTS guard was inverted) and insert a new one.
        let moved = vec![queue_fixture("2", "C:/second")];
        assert_eq!(super::prepare_download_queue(&connection, &moved).unwrap(), 0);
        let rows = DownloadRepository::list(&connection).unwrap();
        let active = rows.iter().find(|row| row.id == second.id).unwrap();
        assert_eq!(active.status, "queued");
        assert_eq!(active.target_path, "C:/first/bilibili:BVTEST00001:2.m4a");
    }

    #[test]
    fn startup_interrupted_row_retries_only_after_failed_not_during_transfer() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid)
                 VALUES ('source','bilibili','BVTEST00001',1);",
            )
            .unwrap();
        queue_track(&connection, "1");
        let entry = vec![queue_fixture("1", "C:/music")];
        assert_eq!(super::prepare_download_queue(&connection, &entry).unwrap(), 1);
        let first = DownloadRepository::list(&connection).unwrap().remove(0);
        assert_eq!(
            super::claim_download(&connection, "new", &entry[0].track_id, "path").unwrap(),
            first.id
        );
        // A fresh process would run this in Database::open. Until then a live
        // downloading row cannot be taken over or replaced, even for a new session.
        assert_eq!(super::prepare_download_queue(&connection, &entry).unwrap(), 0);
        assert!(super::claim_download(&connection, "new", &entry[0].track_id, "path").is_err());
        connection
            .execute(
                "UPDATE downloads SET status='failed',error_message='上次下载被中断，可以重新下载' WHERE id=?1",
                [&first.id],
            )
            .unwrap();
        assert_eq!(super::prepare_download_queue(&connection, &entry).unwrap(), 1);
        let second = DownloadRepository::list(&connection).unwrap().remove(0);
        assert_ne!(first.id, second.id);
        assert_eq!(second.status, "queued");
        assert_eq!(second.received_bytes, 0);
        assert_eq!(second.error_message, None);
    }

    #[test]
    fn completed_or_queued_rows_are_not_replaced_and_failed_retry_is_a_fresh_row() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid)
                 VALUES ('source','bilibili','BVTEST00001',1);",
            )
            .unwrap();
        queue_track(&connection, "1");
        let entry = vec![queue_fixture("1", "C:/music")];
        assert_eq!(super::prepare_download_queue(&connection, &entry).unwrap(), 1);
        let saved = DownloadRepository::list(&connection).unwrap().remove(0);
        DownloadRepository::complete(&connection, &saved.id, 7).unwrap();
        assert_eq!(super::prepare_download_queue(&connection, &entry).unwrap(), 0);
        assert_eq!(DownloadRepository::list(&connection).unwrap()[0].id, saved.id);
        connection
            .execute(
                "UPDATE downloads SET status='missing' WHERE id=?1",
                [&saved.id],
            )
            .unwrap();
        assert_eq!(super::prepare_download_queue(&connection, &entry).unwrap(), 1);
        let retry = DownloadRepository::list(&connection).unwrap().remove(0);
        assert_ne!(saved.id, retry.id);
        assert_eq!(retry.status, "queued");
    }

    #[test]
    fn single_downloads_still_create_an_owned_row_and_block_double_starts() {
        use super::DownloadClaimError;
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid)
                 VALUES ('source','bilibili','BVTEST00001',1);",
            )
            .unwrap();
        queue_track(&connection, "1");
        let track = "bilibili:BVTEST00001:1";
        assert_eq!(
            super::claim_download(&connection, "solo", track, "C:/music/song.m4a").unwrap(),
            "solo"
        );
        assert_eq!(
            super::claim_download(&connection, "double", track, "C:/music/other.m4a"),
            Err(DownloadClaimError::InProgress)
        );
        let rows = DownloadRepository::list(&connection).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "solo");
        assert_eq!(rows[0].status, "downloading");
        assert_eq!(rows[0].target_path, "C:/music/song.m4a");
        DownloadRepository::fail(&connection, "solo", "fixture").unwrap();
        assert_eq!(
            super::claim_download(&connection, "after-failure", track, "C:/music/retry.m4a").unwrap(),
            "after-failure"
        );
        let rows = DownloadRepository::list(&connection).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, "after-failure");
        assert_eq!(rows[0].status, "downloading");
        assert_eq!(rows[1].id, "solo");
        assert_eq!(rows[1].status, "failed");
    }

    #[test]
    fn legacy_duplicate_queued_rows_claim_exactly_one() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid)
                 VALUES ('source','bilibili','BVTEST00001',1);",
            )
            .unwrap();
        let track = "bilibili:BVTEST00001:1";
        queue_track(&connection, "1");
        DownloadRepository::create(&connection, "older", track, "older.m4a").unwrap();
        DownloadRepository::create(&connection, "newer", track, "newer.m4a").unwrap();
        assert_eq!(
            super::claim_download(&connection, "unused", track, "target.m4a").unwrap(),
            "newer"
        );
        let rows = DownloadRepository::list(&connection).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, "older");
        assert_eq!(rows[0].status, "queued");
        assert_eq!(rows[1].id, "newer");
        assert_eq!(rows[1].status, "downloading");
    }

    #[test]
    fn cancellation_only_fails_waiting_rows_preserves_finished_rows_and_account_scope() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO source_items(id,provider,bvid,cid)
                 VALUES ('source','bilibili','BVTEST00001',1);",
            )
            .unwrap();
        for id in ["1", "2", "3"] {
            queue_track(&connection, id);
        }
        let track = |id| format!("bilibili:BVTEST00001:{id}");
        DownloadRepository::create(&connection, "done", &track("1"), "one.m4a").unwrap();
        DownloadRepository::complete(&connection, "done", 6).unwrap();
        DownloadRepository::create(&connection, "live", &track("2"), "two.m4a").unwrap();
        DownloadRepository::progress(&connection, "live", 3, Some(6)).unwrap();
        DownloadRepository::create(&connection, "waiting", &track("3"), "three.m4a").unwrap();
        let ids = vec![track("1"), track("2"), track("3")];
        assert_eq!(
            super::cancel_queued_downloads(&connection, &ids, None).unwrap(),
            1
        );
        assert_eq!(
            super::cancel_queued_downloads(&connection, &ids, Some("   ")).unwrap(),
            0
        );
        let rows = DownloadRepository::list(&connection).unwrap();
        assert_eq!(rows.len(), 3);
        let status = |id| rows.iter().find(|row| row.id == id).unwrap().status.as_str();
        assert_eq!(status("done"), "completed");
        assert_eq!(status("live"), "downloading");
        assert_eq!(status("waiting"), "failed");
        let waiting = rows.iter().find(|row| row.id == "waiting").unwrap();
        assert_eq!(waiting.error_message.as_deref(), Some("批量下载已取消，可以重新下载"));
        let session = crate::infrastructure::database::account_session(&connection).unwrap();
        // Cancelled rows are failed terminal rows, so the batch retry can prepare
        // a fresh row without colliding with the cancelled one.
        assert_eq!(
            super::prepare_download_queue(&connection, &[queue_fixture("3", "C:/music")]).unwrap(),
            1
        );
    }
}
