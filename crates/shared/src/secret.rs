//! Comparison of tokens.

use crate::sha256;

/// The time of the comparison says nothing about the secret, not even its length.
pub fn is_same(a: &str, b: &str) -> bool {
    let (a, b) = (sha256::digest(a.as_bytes()), sha256::digest(b.as_bytes()));
    a.iter()
        .zip(b)
        .fold(0, |difference, (x, y)| difference | (x ^ y))
        == 0
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_equal_texts_are_the_same() {
        assert!(super::is_same("token", "token"));
        for other in ["", "toke", "tokens", "tokem"] {
            assert!(!super::is_same("token", other), "{other}");
        }
    }
}
