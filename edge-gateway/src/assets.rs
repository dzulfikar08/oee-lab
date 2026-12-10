//! The plant asset register from the shared contract: which machine is which Modbus unit,
//! where it sits (for the subject) and which products its product index refers to.
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct Product {
    pub product: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Asset {
    pub code: String,
    pub site: String,
    pub area: String,
    pub line: String,
    pub products: Vec<Product>,
    /// Set for machines that speak IPC-CFX (their CFX handle): the cfx-adapter covers them,
    /// this gateway does not poll them.
    #[serde(default)]
    pub cfx: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Register {
    pub machines: Vec<Asset>,
}

impl Asset {
    pub fn subject(&self, kind: &str) -> String {
        format!("oee.v1.{}.{}.{}.{}.{}", self.site, self.area, self.line, self.code, kind)
    }
}

pub fn load(path: &str) -> anyhow::Result<Register> {
    Ok(serde_json::from_str(&std::fs::read_to_string(path)?)?)
}
