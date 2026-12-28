pub struct Store;

impl Store {
    pub fn new() -> Self {
        Store
    }
    pub fn count(&self) -> u32 {
        helper()
    }
}

pub fn helper() -> u32 {
    1
}
