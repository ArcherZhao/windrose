import React from "react";
import { createRoot } from "react-dom/client";
import { Workspace } from "./main.jsx";

if (navigator.standalone === true) document.documentElement.classList.add("ios-standalone");
createRoot(document.getElementById("root")).render(<Workspace />);
