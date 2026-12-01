import { css } from "styled-components";
import { theme } from "../theme";

/** `fixed inset-0 z-50 bg-black/50` with a fade: the backdrop of Dialog, AlertDialog and Sheet. */
export const backdropStyles = css`
  position: fixed;
  inset: 0;
  z-index: ${theme.z.overlay};
  ${theme.color.scrim.asBg}
  &[data-state="closed"] {
    ${theme.motion.exit()}
    ${theme.motion.exitTo({ opacity: 0 })}
  }
  &[data-state="open"] {
    ${theme.motion.enter()}
    ${theme.motion.enterFrom({ opacity: 0 })}
  }
`;

/** The centered panel of Dialog and AlertDialog, zooming in from 95%. */
export const centeredPanelStyles = css`
  position: fixed;
  top: 50%;
  left: 50%;
  z-index: ${theme.z.overlay};
  ${theme.grid.gap("group")}
  width: 100%;
  max-width: calc(100% - ${theme.size(8)});
  translate: -50% -50%;
  ${theme.surface.modal.padding}
  transition-duration: ${theme.motion.duration.normal};

  &[data-state="closed"] {
    ${theme.motion.exit({ duration: "normal" })}
    ${theme.motion.exitTo({ opacity: 0, scale: 0.95 })}
  }
  &[data-state="open"] {
    ${theme.motion.enter({ duration: "normal" })}
    ${theme.motion.enterFrom({ opacity: 0, scale: 0.95 })}
  }
`;

/** The top-right close button of Dialog and Sheet. */
export const closeButtonStyles = css`
  position: absolute;
  top: ${theme.size(4)};
  right: ${theme.size(4)};
  border-radius: ${theme.radius.xs};
  opacity: 0.7;
  ${theme.motion.transition("opacity")}

  ${theme.state.hover("opacity: 1;")}
  &:focus {
    ${theme.effects.ringWidth("2px")}
    ${theme.effects.ringColor(theme.color.focus)}
    ${theme.effects.ringOffset("2px", theme.color.canvas)}
    ${theme.effects.outlineHidden}
  }
  &:disabled {
    pointer-events: none;
  }
`;

/** `text-sm text-muted-foreground`, the description under a dialog or sheet title. */
export const descriptionStyles = css`
  ${theme.type.body.secondary}
`;
