//! Plain text: encoding (BOM, UTF-8, else Windows-1252) and binary detection.

use super::TextOut;

/// Decodes bytes of unknown encoding: BOM (UTF-8, UTF-16 LE/BE) first, then UTF-8 if valid,
/// else Windows-1252 (the usual encoding of old French text files).
pub fn decode(bytes: &[u8]) -> String {
    if let Some((enc, bom)) = encoding_rs::Encoding::for_bom(bytes) {
        return enc
            .decode_without_bom_handling(&bytes[bom..])
            .0
            .into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_owned(),
        // Valid UTF-8 cut in the middle of a char (bounded read): keep the valid part.
        Err(e) if e.error_len().is_none() => {
            String::from_utf8_lossy(&bytes[..e.valid_up_to()]).into_owned()
        }
        Err(_) => encoding_rs::WINDOWS_1252.decode(bytes).0.into_owned(),
    }
}

/// Looks binary: a NUL byte in the first 8 KB (no BOM: UTF-16 text has a BOM, or it is not read).
pub fn looks_binary(bytes: &[u8]) -> bool {
    encoding_rs::Encoding::for_bom(bytes).is_none() && bytes.iter().take(8192).any(|b| *b == 0)
}

pub fn extract(bytes: &[u8], out: &mut TextOut) {
    if looks_binary(bytes) {
        return;
    }
    out.push(&decode(bytes));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf8_utf16_and_windows_1252() {
        assert_eq!(decode("été".as_bytes()), "été");
        assert_eq!(decode(b"\xEF\xBB\xBFabc"), "abc");
        assert_eq!(decode(b"\xFF\xFEe\x00t\x00\xE9\x00"), "eté");
        assert_eq!(decode(b"caf\xE9 \x80"), "café €");
        assert_eq!(decode(b"caf\xC3"), "caf"); // cut UTF-8
    }

    #[test]
    fn skips_binary() {
        let mut o = TextOut::new(100);
        extract(b"\x7fELF\x00\x00abc", &mut o);
        assert_eq!(o.text, "");
    }
}
