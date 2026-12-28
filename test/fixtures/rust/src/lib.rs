pub mod store;
use crate::store::Store;

pub fn run() -> u32 {
    let s = Store::new();
    s.count();
    store::helper()
}
