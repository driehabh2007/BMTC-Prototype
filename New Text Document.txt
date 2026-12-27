import streamlit as st
import streamlit.components.v1 as components
from pathlib import Path

st.set_page_config(layout="wide", page_title="BMTC Prototype")

# Remove default Streamlit padding
st.markdown("<style>.block-container{padding:0rem;max-width:100%;}</style>", unsafe_allow_html=True)

# Read your HTML, CSS, and JS files
html = Path("index.html").read_text(encoding="utf-8")
css = Path("styles.css").read_text(encoding="utf-8")
js = Path("app.js").read_text(encoding="utf-8")

# Inline CSS and JS so they load cleanly inside Streamlit
html = html.replace('<link rel="stylesheet" href="styles.css">', f"<style>{css}</style>")
html = html.replace('<script src="app.js"></script>', f"<script>{js}</script>")

components.html(html, height=900, scrolling=True)
