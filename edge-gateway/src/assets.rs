//! The plant asset register from the shared contract: which machine is which Modbus unit,
//! where it sits (for the MQTT topic) and which products its product index refers to.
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
}

#[derive(Debug, Deserialize)]
pub struct Register {
    pub machines: Vec<Asset>,
}

impl Asset {
    pub fn topic(&self, kind: &str) -> String {
        format!("oee/v1/{}/{}/{}/{}/{}", self.site, self.area, self.line, self.code, kind)
    }
}

pub fn load(path: &str) -> anyhow::Result<Register> {
    Ok(serde_json::from_str(&std::fs::read_to_string(path)?)?)
}
