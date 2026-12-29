import type { Meta, StoryObj } from "@storybook/react-vite";
import NoServers from "./NoServers";
import { withMcpxStore, withQueryClient } from "@/stories/decorators";
import { MemoryRouter } from "react-router-dom";

const meta = {
  title: "Dashboard/Diagram/NoServers",
  component: NoServers,
  decorators: [
    withMcpxStore(),
    withQueryClient,
    (Story) => (
      <MemoryRouter>
        <div style={{ width: 300, padding: 24 }}>
          <Story />
        </div>
      </MemoryRouter>
    ),
  ],
} satisfies Meta<typeof NoServers>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
