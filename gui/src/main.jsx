import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/layout.css";
import "./styles/components.css";
import "./styles/motion.css";
import "./styles/intro.css";
import App from "./App.jsx";
import { installMotionDebug } from "./lib/motion.js";
import { installMotionClock } from "./lib/motionClock.js";

installMotionClock();
installMotionDebug();

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
