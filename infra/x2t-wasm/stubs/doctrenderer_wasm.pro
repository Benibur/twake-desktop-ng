# x2t-wasm: libdoctrenderer.a without a JS engine (see doctrenderer_wasm.cpp). Copied by build.sh into
# <core>/DesktopEditor/doctrenderer/wasm/ and built like the other core libraries.
QT -= core gui
TARGET = doctrenderer
TEMPLATE = lib
CONFIG += staticlib

CORE_ROOT_DIR = $$PWD/../../..
PWD_ROOT_DIR = $$PWD
include($$CORE_ROOT_DIR/Common/base.pri)

DEFINES += DOCTRENDERER_USE_DYNAMIC_LIBRARY_BUILDING
SOURCES += doctrenderer_wasm.cpp
