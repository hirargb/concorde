//! Command lines of the form `<value> --name value --flag`.

use std::collections::HashMap;

#[derive(Debug, Default)]
pub struct Args {
    pub positional: Vec<String>,
    options: HashMap<String, String>,
    flags: Vec<String>,
}

impl Args {
    /// An option that is in neither list is an error, because a typing mistake must not be silent.
    pub fn parse(
        given: impl IntoIterator<Item = String>,
        options: &[&str],
        flags: &[&str],
    ) -> Result<Self, String> {
        let mut args = Args::default();
        let mut given = given.into_iter();
        while let Some(text) = given.next() {
            let Some(long) = text.strip_prefix("--") else {
                args.positional.push(text);
                continue;
            };
            let (name, inline) = match long.split_once('=') {
                Some((name, value)) => (name, Some(value.to_string())),
                None => (long, None),
            };
            if flags.contains(&name) && inline.is_none() {
                args.flags.push(name.to_string());
            } else if options.contains(&name) {
                let value = inline.or_else(|| given.next());
                let value = value.ok_or_else(|| format!("--{name} needs a value"))?;
                args.options.insert(name.to_string(), value);
            } else {
                return Err(format!("unknown option {text}"));
            }
        }
        Ok(args)
    }

    pub fn has(&self, flag: &str) -> bool {
        self.flags.iter().any(|given| given == flag)
    }

    pub fn option<'a>(&'a self, name: &str, default: &'a str) -> &'a str {
        self.options.get(name).map_or(default, String::as_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Result<Args, String> {
        let given = text.split_whitespace().map(str::to_string);
        Args::parse(given, &["port", "host"], &["remove"])
    }

    #[test]
    fn options_and_flags_can_be_anywhere() {
        let args = parse("--port 80 folder --host=::1 --remove").unwrap();
        assert_eq!(args.positional, ["folder"]);
        assert_eq!(
            (args.option("port", "1"), args.option("host", "x")),
            ("80", "::1")
        );
        assert!(args.has("remove"));
        assert_eq!(parse("").unwrap().option("port", "1"), "1");
    }

    #[test]
    fn a_mistake_is_an_error() {
        assert_eq!(parse("--prot 80").unwrap_err(), "unknown option --prot");
        assert_eq!(parse("--port").unwrap_err(), "--port needs a value");
        assert_eq!(
            parse("--remove=no").unwrap_err(),
            "unknown option --remove=no"
        );
    }
}
