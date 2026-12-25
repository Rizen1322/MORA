fn main() -> std::io::Result<()> {
    let icon = "../desktop/assets/icon.ico";
    println!("cargo:rerun-if-changed={icon}");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        winresource::WindowsResource::new()
            .set_icon(icon)
            .set("ProductName", "MORA")
            .set("FileDescription", "MORA")
            .compile()?;
    }
    Ok(())
}
