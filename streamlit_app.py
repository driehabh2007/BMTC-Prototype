import base64
import re
from pathlib import Path
import streamlit as st
import streamlit.components.v1 as components

st.set_page_config(layout="wide", page_title="BMTC Prototype")
st.markdown(
    "<style>.block-container{padding:0rem;max-width:100%;} header,footer{visibility:hidden;}</style>",
    unsafe_allow_html=True,
)

root = Path(__file__).parent

@st.cache_data
def build_standalone_html() -> str:
    html = (root / "index.html").read_text(encoding="utf-8")
    css = (root / "styles.css").read_text(encoding="utf-8")
    js = (root / "app.js").read_text(encoding="utf-8")

    # Bundle all local binary/data files into base64
    assets = {}
    for ext in ("*.wasm", "*.gz", "*.json"):
        for f in root.glob(ext):
            assets[f.name] = base64.b64encode(f.read_bytes()).decode("ascii")

    # Intercept fetch() in the browser so local files load from base64
    fetch_shim = f"""
    <script>
    (function() {{
        const BUNDLED_ASSETS = {assets!r};
        const origFetch = window.fetch.bind(window);
        window.fetch = async function(input, init) {{
            const url = (typeof input === "string") ? input : (input && input.url) || "";
            const cleanName = url.split("?")[0].split("/").pop();
            if (BUNDLED_ASSETS[cleanName]) {{
                const binStr = atob(BUNDLED_ASSETS[cleanName]);
                const bytes = new Uint8Array(binStr.length);
                for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
                const contentType = cleanName.endsWith(".wasm")
                    ? "application/wasm"
                    : cleanName.endsWith(".gz")
                    ? "application/gzip"
                    : "application/json";
                return new Response(bytes, {{
                    status: 200,
                    headers: {{ "Content-Type": contentType }}
                }});
            }}
            return origFetch(input, init);
        }};
    }})();
    </script>
    """

    # Inject CSS and fetch shim into <head>, and inline app.js
    html = re.sub(r'<link[^>]*href=["\']\.?/?styles\.css["\'][^>]*>', f"<style>{css}</style>", html)
    if "<head>" in html:
        html = html.replace("<head>", f"<head>{fetch_shim}", 1)
    else:
        html = fetch_shim + html

    html = re.sub(
        r'<script[^>]*src=["\']\.?/?app\.js["\'][^>]*></script>',
        lambda _: f"<script>{js}</script>",
        html,
    )
    return html

components.html(build_standalone_html(), height=950, scrolling=True)
