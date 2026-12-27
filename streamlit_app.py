import threading
import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import streamlit as st
import streamlit.components.v1 as components

st.set_page_config(layout="wide", page_title="BMTC Prototype")
st.markdown("<style>.block-container{padding:0rem;max-width:100%;}</style>", unsafe_allow_html=True)

@st.cache_resource
def start_static_server():
    root = str(Path(__file__).parent.resolve())
    handler = functools.partial(SimpleHTTPRequestHandler, directory=root)
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return port

port = start_static_server()
components.iframe(f"http://127.0.0.1:{port}/index.html", height=950, scrolling=True)
