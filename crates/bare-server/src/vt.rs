//! `vt100` callbacks (title + OSC 7 `cwd`) and run-length-encoded snapshot conversion.

use bare_protocol::{TerminalColor, TerminalLine, TerminalSpan};
use vt100::{Callbacks, Color, Screen};

/// Sideband terminal metadata populated while `vt100::Parser` advances over PTY output.
#[derive(Debug, Clone)]
pub struct TerminalCallbacks {
    pub title: String,
    pub cwd: String,
    pending_responses: Vec<u8>,
}

impl TerminalCallbacks {
    pub fn new(initial_cwd: String) -> Self {
        Self {
            title: String::new(),
            cwd: initial_cwd,
            pending_responses: Vec::new(),
        }
    }

    /// Drains any VT query replies queued during the latest `Parser::process` call.
    pub fn take_responses(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.pending_responses)
    }
}

impl Callbacks for TerminalCallbacks {
    fn set_window_title(&mut self, _: &mut Screen, title: &[u8]) {
        self.title = String::from_utf8_lossy(title).into_owned();
    }

    fn unhandled_csi(
        &mut self,
        screen: &mut Screen,
        i1: Option<u8>,
        i2: Option<u8>,
        params: &[&[u16]],
        c: char,
    ) {
        let first_param = params
            .first()
            .and_then(|sub| sub.first().copied())
            .unwrap_or(0);

        match (i1, i2, c, first_param) {
            // Primary Device Attributes (DA1): report VT100 with Advanced Video Option.
            (None, None, 'c', 0) => {
                self.pending_responses.extend_from_slice(b"\x1b[?1;2c");
            }
            // Secondary Device Attributes (DA2).
            (Some(b'>'), None, 'c', 0) => {
                self.pending_responses.extend_from_slice(b"\x1b[>0;0;0c");
            }
            // XTVERSION query (e.g. fish startup probe).
            (Some(b'>'), None, 'q', 0) => {
                self.pending_responses.extend_from_slice(b"\x1bP>|bare\x1b\\");
            }
            // Device Status Report (DSR): terminal OK.
            (None, None, 'n', 5) => {
                self.pending_responses.extend_from_slice(b"\x1b[0n");
            }
            // Cursor Position Report (CPR), 1-based.
            (None, None, 'n', 6) => {
                let (row, col) = screen.cursor_position();
                let reply = format!("\x1b[{};{}R", row + 1, col + 1);
                self.pending_responses.extend_from_slice(reply.as_bytes());
            }
            // Extended Cursor Position Report (DECXCPR), 1-based.
            (Some(b'?'), None, 'n', 6) => {
                let (row, col) = screen.cursor_position();
                let reply = format!("\x1b[?{};{}R", row + 1, col + 1);
                self.pending_responses.extend_from_slice(reply.as_bytes());
            }
            _ => {}
        }
    }

    fn unhandled_osc(&mut self, _: &mut Screen, params: &[&[u8]]) {
        // OSC 7 carries the shell's working directory as a `file://host/path` URI.
        if let [b"7", raw_uri] = params
            && let Ok(uri) = std::str::from_utf8(raw_uri)
            && let Some(cwd) = parse_osc7_cwd(uri)
        {
            self.cwd = cwd;
        }
    }
}

/// Extracts and percent-decodes a filesystem path from an OSC 7 `file://host/path` URI.
pub fn parse_osc7_cwd(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?;
    let path_start = rest.find('/')?;
    let raw_path = &rest[path_start..];
    let decoded = percent_decode(raw_path)?;

    // Strip the leading slash before a Windows drive letter (`/C:/...` -> `C:/...`).
    #[cfg(windows)]
    let decoded = if decoded.len() >= 3
        && decoded.as_bytes()[0] == b'/'
        && decoded.as_bytes()[1].is_ascii_alphabetic()
        && decoded.as_bytes()[2] == b':'
    {
        decoded[1..].to_string()
    } else {
        decoded
    };

    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_digit(bytes[i + 1])?;
            let lo = hex_digit(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }

    String::from_utf8(out).ok()
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn convert_color(color: Color) -> TerminalColor {
    match color {
        Color::Default => TerminalColor::Default,
        Color::Idx(index) => TerminalColor::Indexed { index },
        Color::Rgb(r, g, b) => TerminalColor::Rgb { r, g, b },
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct SpanStyle {
    fg: TerminalColor,
    bg: TerminalColor,
    bold: bool,
    italic: bool,
    underline: bool,
    inverse: bool,
}

/// Converts the currently visible rows of `screen` into compact styled spans.
///
/// Adjacent single-column cells with identical attributes are merged so snapshots stay small.
/// Wide cells (CJK/emoji) and multi-codepoint grapheme clusters are emitted as standalone spans
/// so the Canvas renderer keeps exact column alignment without measuring combined strings.
pub fn encode_screen_lines(screen: &Screen) -> Vec<TerminalLine> {
    let (rows, cols) = screen.size();
    let row_count = rows.get();
    let col_count = cols.get();
    let mut lines = Vec::with_capacity(row_count as usize);

    for row in 0..row_count {
        let mut spans = Vec::new();
        let mut current: Option<(SpanStyle, TerminalSpan)> = None;

        for col in 0..col_count {
            let Some(cell) = screen.cell(row, col) else {
                continue;
            };
            if cell.is_wide_continuation() {
                continue;
            }

            let style = SpanStyle {
                fg: convert_color(cell.fgcolor()),
                bg: convert_color(cell.bgcolor()),
                bold: cell.bold(),
                italic: cell.italic(),
                underline: cell.underline(),
                inverse: cell.inverse(),
            };
            let has_contents = cell.has_contents();
            let is_visible_blank =
                style.bg != TerminalColor::Default || style.inverse || style.underline;

            // Skip empty unstyled cells so trailing whitespace and untouched rows cost zero bytes.
            if !has_contents && !is_visible_blank {
                if let Some((_, span)) = current.take() {
                    spans.push(span);
                }
                continue;
            }

            let text = if has_contents { cell.contents() } else { " " };
            let cell_width: u16 = if cell.is_wide() { 2 } else { 1 };
            let is_standalone = cell.is_wide() || text.chars().count() > 1;

            if is_standalone {
                if let Some((_, span)) = current.take() {
                    spans.push(span);
                }
                spans.push(TerminalSpan {
                    start_col: col,
                    col_width: cell_width,
                    text: text.to_string(),
                    fg: style.fg,
                    bg: style.bg,
                    bold: style.bold,
                    italic: style.italic,
                    underline: style.underline,
                    inverse: style.inverse,
                });
                continue;
            }

            match &mut current {
                Some((active_style, span))
                    if *active_style == style && span.start_col + span.col_width == col =>
                {
                    span.text.push_str(text);
                    span.col_width += cell_width;
                }
                _ => {
                    if let Some((_, span)) = current.take() {
                        spans.push(span);
                    }
                    current = Some((
                        style,
                        TerminalSpan {
                            start_col: col,
                            col_width: cell_width,
                            text: text.to_string(),
                            fg: style.fg,
                            bg: style.bg,
                            bold: style.bold,
                            italic: style.italic,
                            underline: style.underline,
                            inverse: style.inverse,
                        },
                    ));
                }
            }
        }

        if let Some((_, span)) = current.take() {
            spans.push(span);
        }
        lines.push(TerminalLine {
            spans,
            wrapped: screen.row_wrapped(row),
        });
    }

    lines
}

#[cfg(test)]
mod tests {
    use std::num::NonZeroU16;

    use vt100::Parser;

    use super::*;

    #[test]
    fn parses_osc7_uris_and_rejects_invalid_inputs() {
        assert_eq!(
            parse_osc7_cwd("file://localhost/Users/dev/my%20repo"),
            Some("/Users/dev/my repo".into())
        );
        assert_eq!(
            parse_osc7_cwd("file://macbook.local/tmp/bare"),
            Some("/tmp/bare".into())
        );
        assert_eq!(parse_osc7_cwd("https://example.com/path"), None);
        assert_eq!(parse_osc7_cwd("file://localhost/bad%ZZ"), None);
        assert_eq!(parse_osc7_cwd("file://localhost"), None);
    }

    #[test]
    fn encodes_styled_runs_blanks_and_wide_cells() {
        let rows = NonZeroU16::new(3).expect("non-zero rows");
        let cols = NonZeroU16::new(20).expect("non-zero cols");
        let mut parser =
            Parser::new_with_callbacks(rows, cols, 10, TerminalCallbacks::new("/init".into()));

        parser.process(
            b"\x1b]2;bare-test\x07\x1b]7;file://host/Users/dev/proj\x07\
              \x1b[1;38;5;10;48;2;10;20;30mHi\x1b[0m\x1b[1C\x1b[3;4;7m!\x1b[0m\r\n\
              \xE4\xB8\xADa",
        );

        assert_eq!(parser.callbacks().title, "bare-test");
        assert_eq!(parser.callbacks().cwd, "/Users/dev/proj");

        let lines = encode_screen_lines(parser.screen());
        assert_eq!(lines.len(), 3);

        // Row 0: styled "Hi", unstyled space skipped, styled inverse/underline/italic "!".
        assert_eq!(lines[0].spans.len(), 2);
        assert_eq!(lines[0].spans[0].start_col, 0);
        assert_eq!(lines[0].spans[0].col_width, 2);
        assert_eq!(lines[0].spans[0].text, "Hi");
        assert_eq!(
            lines[0].spans[0].fg,
            TerminalColor::Indexed { index: 10 }
        );
        assert_eq!(
            lines[0].spans[0].bg,
            TerminalColor::Rgb {
                r: 10,
                g: 20,
                b: 30
            }
        );
        assert!(lines[0].spans[0].bold);

        assert_eq!(lines[0].spans[1].start_col, 3);
        assert_eq!(lines[0].spans[1].text, "!");
        assert!(lines[0].spans[1].italic);
        assert!(lines[0].spans[1].underline);
        assert!(lines[0].spans[1].inverse);

        // Row 1: CJK wide character stays standalone at width 2, followed by ASCII at col 2.
        assert_eq!(lines[1].spans.len(), 2);
        assert_eq!(lines[1].spans[0].start_col, 0);
        assert_eq!(lines[1].spans[0].col_width, 2);
        assert_eq!(lines[1].spans[0].text, "中");
        assert_eq!(lines[1].spans[1].start_col, 2);
        assert_eq!(lines[1].spans[1].col_width, 1);
        assert_eq!(lines[1].spans[1].text, "a");

        // Row 2: untouched blank line emits zero spans.
        assert!(lines[2].spans.is_empty());
    }

    #[test]
    fn responds_to_device_attribute_and_cursor_position_queries() {
        let rows = NonZeroU16::new(24).expect("non-zero rows");
        let cols = NonZeroU16::new(80).expect("non-zero cols");
        let mut parser =
            Parser::new_with_callbacks(rows, cols, 10, TerminalCallbacks::new("/init".into()));

        parser.process(
            b"\x1b[c\x1b[0c\x1b[>c\x1b[>0c\x1b[>q\x1b[>0q\x1b[5n\x1b[3;5H\x1b[6n\x1b[?6n",
        );
        let replies = parser.callbacks_mut().take_responses();
        assert_eq!(
            String::from_utf8(replies).expect("valid utf-8 replies"),
            "\x1b[?1;2c\x1b[?1;2c\x1b[>0;0;0c\x1b[>0;0;0c\x1bP>|bare\x1b\\\x1bP>|bare\x1b\\\x1b[0n\x1b[3;5R\x1b[?3;5R"
        );
        assert!(parser.callbacks_mut().take_responses().is_empty());
    }
}
