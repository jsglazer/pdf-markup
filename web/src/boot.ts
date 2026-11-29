import { captureBridgeCapabilities } from "./bridge/capability";
import { configureExcalidrawAssetPath } from "./platform/assetPath";

// First, before any other module (bundled dependencies included) can run: take the bridge capability
// token off window and keep private references to postMessage/JSON.stringify (see bridge/capability.ts).
captureBridgeCapabilities(window as unknown as Parameters<typeof captureBridgeCapabilities>[0]);

// Set the local asset path BEFORE Excalidraw's module code runs, then load the app.
configureExcalidrawAssetPath(window, document.baseURI);
void import("./main");
