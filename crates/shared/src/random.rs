//! Random names from the operating system.

/// Text of `bytes` random bytes in hexadecimal digits.
pub fn hex(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).expect("the operating system gives no random bytes");
    crate::sha256::to_hex(&buffer)
}
