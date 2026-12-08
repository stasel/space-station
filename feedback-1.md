# Space Station Feedback
In general, the direction is good and very close to what I was expecting.
The goal is to stop editing docker-compose.yaml files to make small changes and this project is achieving that.

## UI
### General
- I want an option to change the primary color of the app, not just purple. (In settings). Use a gentle color palette for this.
- Change the icon to reflect the app name (Space station)

### Projects
- Add a dedicated project settings screen for managing project-specific configurations: name, export, deletion, shared variables etc...
- Add a way to see and manage project's network settings: subnet

### Services
#### Service list/squares
- Add right click context menu for service actions (start, stop, restart, ...)
- Add right click context menu on an empty space for creating a new service from Container or Github

#### New service
- When creating a new service, make the "Docker Image"-"GitHub" look more like tabs
- Make the dialog in a fixed size so switching between tabs will not change the height of the dialog.
- Docker Image: Remove the suggestion tags buttons on the bottom of the dialog
- Docker image: "Skip with check button is not clear". Let's remove this step and always pull the image 
- GitHub: Add an repo autocomplete feature for the repository field after typing the username (e.g stasel/a will autocomplete to stasel/awesome-repo)
- Github: - Change to a github icon
- Github: Root directory, dockerfile and build target - make all in a new line with a wider text. A
- GitHub: "Build target" is not clear, add more details with an info icon and a tooltip
- New service next step: "Container port" - use the new port UI (Listed below in the exiting service settings)

#### Existing service settings
- I want different tabs for a service:
  - General: Start, stop, restart buttons, General section from the settings, source section from the settings, delete in a danger zone 
  - Networking: HTTP addresses (and an option to add a domain), ports forwarding, network settings
  - Environment: env variables
  - Volumes
  - Deployments (as is today)
  - Metrics (as is today)
  - logs (as is today)
  - Advanced: advanced settings from the service settings that are not included in the other tabs.
- Resources limits: Add a slider when applicable with the max of detected for docker (e.g: CPU cores of the machine).
- Ports overhaul. I suggest a better pay of managing ports.
  - I want one single line per port mapping.
  -  "Container port" field is not clear. It doesn't make sense setting it without port forwarding to host. I also don't know what is the label for. So private ports should not be listed.
  - Auto detection will show all available exposed ports in a read only list on the top for easy reference. 
  - Then have a list of port mappings: source port (container) -> target port (host) and protocol (TCP/UDP)with the ability to add, edit, and remove mappings.
  - Remove the domains (HTTP Tunneling) from the ports section into its own section
- Add capabilities: Add auto complete or a picker for the most common capabilities with information about them.
- Volumes: UI issue for the fields not to be vertically aligned. 
- Volumes: If it's not too difficult, add auto complete for the file system folders. Also, make it more clear how do volumes work if I host the service in a container? 
- Environment: Add auto complete for common environment variables from other projects / shared variables.

### Domains
- Domains: Remove "Email for certificate notices"
- UI is confusing: When there are no DNS keys, the Domains section has a button to do so. Remove that, have only a button to add a new domain there. 

### Networks
- Shared networks should be configurable, allowing users to set subnet and other useful settings. 
- Show what services using that network
- DNS name for the space station itself? How to set it up? We should have an option for this like `station.domain.net` with https of course. (subdomain should be customizable)

### Volumes
- The system will save volumes on disk instead in a Docker volume. This will make it easier to manage and back up the data. Make a special "volumes" folder to manage the volumes in `/data`. Give each volume its own subfolder named after the volume.
- The change requires a UI change in when creating or editing a service: Allow to either create a new volume and mount it to a specific path in the container, or select an existing volume from the system (auto complete)