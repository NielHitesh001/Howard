//! MemoryBackend trait for all storage backends.

use openjarvis_core::{HowardError, RetrievalResult};
use serde_json::Value;

pub trait MemoryBackend: Send + Sync {
    fn backend_id(&self) -> &str;
    fn store(
        &self,
        content: &str,
        source: &str,
        metadata: Option<&Value>,
    ) -> Result<String, HowardError>;
    fn retrieve(
        &self,
        query: &str,
        top_k: usize,
    ) -> Result<Vec<RetrievalResult>, HowardError>;
    fn delete(&self, doc_id: &str) -> Result<bool, HowardError>;
    fn clear(&self) -> Result<(), HowardError>;
    fn count(&self) -> Result<usize, HowardError>;
}
