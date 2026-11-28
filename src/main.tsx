import { createRoot } from "react-dom/client";
import App from "./App";
import { android } from "./api";
import "./styles.css";
import "./styles-compat.css";
import "./mobile.css";

document.documentElement.dataset.platform = android ? "android" : "desktop";
createRoot(document.getElementById("root")!).render(<App />);
