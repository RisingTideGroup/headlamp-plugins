// headlamp-install puts the Rising Tide stack (deploy/install.yaml: Headlamp with our plugins, the
// Cloudflare Tunnel, Keel) on a cluster in one run, and publishes Headlamp at a hostname behind
// Cloudflare Access. See README.md in this directory.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime/debug"

	"k8s.io/client-go/tools/clientcmd"
)

func main() {
	var o options
	var yes, version bool
	flag.StringVar(&o.kubeconfig, "kubeconfig", "", "kubeconfig file (default: $KUBECONFIG, else ~/.kube/config)")
	flag.StringVar(&o.context, "context", "", "kubeconfig context (default: the current one)")
	flag.StringVar(&o.hostname, "hostname", "", `public hostname for Headlamp, or "none" to install without publishing it`)
	flag.StringVar(&o.allow, "allow", "", "who may open it: email addresses and @domains, comma-separated")
	flag.StringVar(&o.tunnel, "tunnel", "", "name of the Cloudflare Tunnel to create (default: the kubeconfig's cluster name)")
	flag.BoolVar(&o.takeOver, "update-existing", false, "update an installation that was not made by this program")
	flag.BoolVar(&yes, "yes", false, "do not ask for confirmation; needs -context")
	flag.BoolVar(&version, "version", false, "print the version")
	flag.Usage = func() {
		fmt.Fprint(flag.CommandLine.Output(), `Usage: headlamp-install [flags]

Asks for whatever the flags and these environment variables leave out:
  CLOUDFLARE_API_TOKEN       kept in the cluster for the tunnel manager
  CLOUDFLARE_ACCESS_TOKEN    used once to create the login page, if the token above may not
  DIGITALOCEAN_ACCESS_TOKEN  used once to add addresses to the control-plane firewall

`)
		flag.PrintDefaults()
	}
	flag.Parse()
	if version {
		if b, ok := debug.ReadBuildInfo(); ok {
			fmt.Println(b.Main.Version)
		}
		return
	}
	if err := start(o, yes); err != nil {
		fmt.Fprintln(os.Stderr, "\nheadlamp-install:", err)
		os.Exit(1)
	}
}

func start(o options, yes bool) error {
	if flag.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", flag.Arg(0))
	}
	if yes && o.context == "" {
		return errors.New("-yes needs -context, so the cluster is always named")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	u := newUI(yes)

	rules := clientcmd.NewDefaultClientConfigLoadingRules()
	path, err := u.ask("Kubeconfig file", o.kubeconfig, rules.GetDefaultFilename(), "-kubeconfig", func(s string) error {
		_, err := os.Stat(s)
		return err
	})
	if err != nil {
		return err
	}
	rules.ExplicitPath = path
	cc := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(rules, &clientcmd.ConfigOverrides{CurrentContext: o.context})
	raw, err := cc.RawConfig()
	if err != nil {
		return err
	}
	name := o.context
	if name == "" {
		name = raw.CurrentContext
	}
	c, ok := raw.Contexts[name]
	if !ok {
		return fmt.Errorf("the kubeconfig has no context %q", name)
	}
	cfg, err := cc.ClientConfig()
	if err != nil {
		return err
	}
	return install(ctx, u, o, target{context: name, cluster: c.Cluster, config: cfg}, realEndpoints)
}
