use futures_util::StreamExt;

use crate::error::{AppError, AppResult};

pub async fn for_each_event(
    response: reqwest::Response,
    mut on_data: impl FnMut(&str) -> AppResult<()>,
) -> AppResult<()> {
    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| AppError::wrap("读取模型流式响应失败", error))?;
        buffer.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buffer.find('\n') {
            let line = buffer[..pos].trim_end_matches('\r').to_string();
            buffer.drain(..=pos);
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.trim();
                if !data.is_empty() && data != "[DONE]" {
                    on_data(data)?;
                }
            }
        }
    }
    if let Some(data) = buffer.trim().strip_prefix("data:") {
        let data = data.trim();
        if !data.is_empty() && data != "[DONE]" {
            on_data(data)?;
        }
    }
    Ok(())
}
